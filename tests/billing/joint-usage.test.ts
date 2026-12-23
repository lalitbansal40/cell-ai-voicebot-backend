import { Types } from 'mongoose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { credit } from '../../src/core/billing/engine';
import type { MetaPricingPoint } from '../../src/core/meta';
import { AccountModel } from '../../src/db/models/account.model';
import { LedgerEntryModel } from '../../src/db/models/ledger-entry.model';
import { MessageModel } from '../../src/db/models/message.model';
import { NotificationModel } from '../../src/db/models/notification.model';
import { WalletModel } from '../../src/db/models/wallet.model';
import { WhatsAppChannelModel } from '../../src/db/models/whatsapp-channel.model';
import { WhatsAppJointUsageModel } from '../../src/db/models/whatsapp-joint-usage.model';
import { ledgerRows } from '../../src/modules/analytics/definitions';
import { getUsage } from '../../src/modules/wallet/usage.service';
import { sealSecret, type WhatsAppContext } from '../../src/modules/whatsapp/context';
import { releaseJointLock, takeJointLock } from '../../src/modules/whatsapp/joint-locks';
import { marginReport } from '../../src/modules/whatsapp-billing/admin.service';
import {
  JOINT_USAGE_GATE_KEY,
  JOINT_USAGE_LOCK_KEY,
  jointUsageReport,
  outsidePrice,
  outsideVolumes,
  runJointUsage,
} from '../../src/modules/whatsapp-billing/joint-usage';
import { invalidateWhatsAppPricingCache } from '../../src/modules/whatsapp-billing/pricing.service';
import { createTestAccount } from '../helpers/auth';
import { expectWalletConsistent } from '../helpers/billing';
import { useTestDb } from '../helpers/db';
import { insertChannel, useWhatsAppWorld } from '../helpers/whatsapp';

useTestDb();
const w = useWhatsAppWorld();

const RUPEE = 1_000_000;
const DAY = 86_400_000;
/** "Now": 20 Dec 10:00 UTC → closed days 18 and 19 Dec (lookback 2); 20 Dec is open. */
const NOW = new Date('2026-12-20T10:00:00Z');
const D18 = '2026-12-18';
const D19 = '2026-12-19';
const D20 = '2026-12-20';
/** Shared on 17 Dec → billed from 18 Dec. */
const SHARED = new Date('2026-12-17T08:00:00Z');

let points: MetaPricingPoint[] = [];
const pricing = vi.fn((_token: string, _waba: string, _range: { start: Date; end: Date }) =>
  Promise.resolve(points),
);
const ctx = (): WhatsAppContext => ({
  ...w.ctx,
  meta: { ...w.fake, getPricingAnalytics: pricing },
});
const point = (input: {
  day?: string;
  category: string;
  volume: number;
  cost: number;
  phone?: string | null;
  type?: string;
}): MetaPricingPoint => {
  const start = new Date(`${input.day ?? D19}T00:00:00Z`);
  return {
    start,
    end: new Date(start.getTime() + DAY),
    country: 'IN',
    phone: input.phone === undefined ? P1 : input.phone,
    category: input.category,
    pricingType: input.type ?? 'regular',
    tier: null,
    volume: input.volume,
    cost: input.cost,
  };
};

/** Display numbers (digits) Meta reports with the PHONE dimension. */
const P1 = '919000011111';
const P2 = '919000022222';
const P3 = '919000033333';
const WABA = '300000000000001';

let n = 0;
const account = async (rupees: number, whatsappBilling: Record<string, unknown> | null = null) => {
  n += 1;
  const a = await AccountModel.create({
    name: `JS usage ${String(n)}`,
    slug: `js-usage-${String(n)}-${String(Date.now())}`,
    timezone: 'UTC',
    ...(whatsappBilling ? { whatsappBilling } : {}),
  });
  await credit({
    accountId: a._id,
    type: 'topup',
    amountMicros: Math.max(1, rupees * RUPEE),
    ref: { type: 'manual', id: 'seed' },
    idempotencyKey: `js-seed-${String(n)}`,
  });
  return a;
};
let phoneSeq = 0;
const jointChannel = (
  accountId: Types.ObjectId,
  over: Record<string, unknown> = {},
  line: Record<string, unknown> = {},
) => {
  phoneSeq += 1;
  return insertChannel({
    accountId,
    wabaId: WABA,
    phoneNumberId: String(106540352240000 + phoneSeq),
    displayPhoneNumber: `+${P1}`,
    wabaCurrency: 'INR',
    // held its number long before the billed days (PHONE attribution checks the day)
    connectedAt: new Date('2026-12-01T00:00:00Z'),
    tokenSealed: sealSecret(w.ctx, 'fake_tok_js'),
    creditLine: {
      status: 'attached',
      via: 'pinnacle_joint',
      allocationConfigId: null,
      error: null,
      at: SHARED,
      relayedAt: new Date(SHARED.getTime() - 10 * 60_000),
      sharedAt: SHARED,
      ...line,
    },
    ...over,
  } as never);
};
/** One of our outgoing messages (send time `at`, billing at `billingAt`). */
const sent = (
  accountId: Types.ObjectId,
  channelId: Types.ObjectId,
  input: {
    at: string;
    /** When Meta accepted it (default: none → `at` counts). */
    sentAt?: string;
    billingAt?: string;
    status?: 'held' | 'captured' | 'late_charged' | 'released';
    category?: string;
    metaCategory?: string | null;
    pricingType?: string | null;
  },
) =>
  MessageModel.create({
    accountId,
    channelId,
    contactId: new Types.ObjectId(),
    conversationId: new Types.ObjectId(),
    direction: 'out',
    origin: 'agent',
    type: 'template',
    status: 'delivered',
    clientId: new Types.ObjectId().toString(),
    at: new Date(input.at),
    sentAt: input.sentAt ? new Date(input.sentAt) : null,
    billing: {
      payer: 'platform',
      market: 'IN',
      category: input.category ?? 'marketing',
      estimateMicros: 1_000_000,
      priceMicros: 1_000_000,
      metaCostMicros: 800_000,
      holdId: null,
      status: input.status ?? 'captured',
      billable: input.status === 'held' ? null : true,
      pricingType: input.pricingType ?? (input.status === 'held' ? null : 'regular'),
      metaCategory: input.metaCategory ?? null,
      at: new Date(input.billingAt ?? input.at),
    },
  });
const balance = async (accountId: Types.ObjectId) =>
  (await WalletModel.findOne({ accountId }).lean())?.balanceMicros ?? 0;
const run = (now = NOW) => runJointUsage(ctx(), { now, force: true });
const platformAlerts = () =>
  NotificationModel.countDocuments({ type: 'whatsapp.joint_credit_line_failed' });
const ledger = (accountId: Types.ObjectId) =>
  LedgerEntryModel.find({ accountId, 'ref.type': 'usage' }).sort({ createdAt: 1 }).lean();

beforeAll(async () => {
  // platform bells need a superadmin
  const platform = await createTestAccount({
    isPlatform: true,
    slug: `platform-js-usage-${String(Date.now())}`,
    name: 'Platform',
  });
  await platform.addUser('owner', { platformRole: 'superadmin' });
});
beforeEach(async () => {
  points = [];
  pricing.mockClear();
  invalidateWhatsAppPricingCache();
  await WhatsAppJointUsageModel.deleteMany({});
  await WhatsAppChannelModel.deleteMany({});
  await NotificationModel.deleteMany({ type: 'whatsapp.joint_credit_line_failed' });
  // only this file's keys: joint-credit-line.test.ts runs in parallel on the same Redis
  const keys = [
    ...(await w.redis.keys('wa:joint-usage:*')),
    ...(await w.redis.keys('wa:joint:alert:usage-*')),
  ];
  if (keys.length) await w.redis.del(...keys);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('outside volume math (JS)', () => {
  it('compares volumes: a re-categorised message is never outside; excess splits by category', () => {
    const m = (o: Record<string, number>) => new Map(Object.entries(o)) as never;
    // Meta billed our 3 utility sends as marketing: same volume → nothing outside
    expect([...outsideVolumes(m({ marketing: 3 }), m({ utility: 3 })).values()]).toEqual([0, 0]);
    // 5 more paid messages than ours, spread 4 : 2 over the positive excess → 3 + 2 (sum 5)
    const out = outsideVolumes(
      m({ marketing: 6, utility: 2, service: 1 }),
      m({ marketing: 2, service: 2 }),
    );
    expect(out.get('marketing')).toBe(3);
    expect(out.get('utility')).toBe(2);
    expect(out.get('service')).toBe(0);
    // ours ≥ Meta's → nothing (held counts as covered)
    expect([...outsideVolumes(m({ marketing: 1 }), m({ marketing: 2 })).values()]).toEqual([0]);
  });

  it('price: Meta per-message cost × volume × (1 + markup), or the fixed price × volume', () => {
    expect(
      outsidePrice({
        outsideVolume: 3,
        metaVolume: 4,
        metaCostMicros: 3_000_000,
        markupBps: 1500,
        fixedPriceMicros: null,
      }),
    ).toEqual({ priceMicros: 2_590_000, metaPartMicros: 2_250_000 });
    expect(
      outsidePrice({
        outsideVolume: 2,
        metaVolume: 3,
        metaCostMicros: 2_100_000,
        markupBps: 1500,
        fixedPriceMicros: 900_000,
      }).priceMicros,
    ).toBe(1_800_000);
    expect(
      outsidePrice({
        outsideVolume: 0,
        metaVolume: 3,
        metaCostMicros: 1,
        markupBps: 1500,
        fixedPriceMicros: 1,
      }).priceMicros,
    ).toBe(0);
  });
});

describe('outside-platform usage → wallet (JS)', () => {
  it('bills closed days only, from the day after the share; a rerun charges nothing', async () => {
    const a = await account(100);
    const ch = await jointChannel(a._id);
    await sent(a._id, ch._id, { at: `${D19}T09:00:00Z` });
    points = [
      point({ category: 'marketing', volume: 4, cost: 3 }),
      // today is not closed: never billed
      point({ day: D20, category: 'marketing', volume: 9, cost: 9 }),
    ];
    const first = await run();
    expect(first).toMatchObject({ wabas: 1, charged: 1, failed: 0 });
    expect(pricing.mock.calls[0]?.[2]).toEqual({
      start: new Date(`${D18}T00:00:00Z`),
      end: new Date(`${D20}T00:00:00Z`),
    });
    // 4 paid − 1 ours = 3 outside × ₹0.75 × 1.15 = ₹2.5875 → ₹2.59
    expect(first.chargedMicros).toBe(2_590_000);
    expect(await balance(a._id)).toBe(100 * RUPEE - 2_590_000);
    const row = await WhatsAppJointUsageModel.findOne({ accountId: a._id, day: D19 }).lean();
    expect(row).toMatchObject({
      wabaId: WABA,
      category: 'marketing',
      metaVolume: 4,
      metaCostMicros: 3_000_000,
      ourVolume: 1,
      outsideVolume: 3,
      capturedMicros: 750_000,
      targetMicros: 2_590_000,
      recoveredMicros: 2_590_000,
      seq: 1,
    });
    expect(await WhatsAppJointUsageModel.countDocuments({ day: D20 })).toBe(0);
    const [entry] = await ledger(a._id);
    expect(entry).toMatchObject({
      type: 'whatsapp_charge',
      direction: 'debit',
      status: 'captured',
      amountMicros: 2_590_000,
      ref: { type: 'usage', id: `wa-joint:${WABA}:${D19}:marketing` },
      note: `WhatsApp messages sent outside NotifyNow (Meta bill, ${D19})`,
      breakdown: {
        kind: 'whatsapp',
        waCategory: 'marketing',
        metaCostMicros: 2_250_000,
        markupMicros: 340_000,
      },
    });
    expect((await run()).charged).toBe(0);
    expect(await ledger(a._id)).toHaveLength(1);
    await expectWalletConsistent(a._id);
  });

  it('skips the share day (paid elsewhere) and days before it', async () => {
    const a = await account(100);
    await jointChannel(a._id, {}, { sharedAt: new Date(`${D18}T05:00:00Z`) });
    points = [
      point({ day: D18, category: 'marketing', volume: 5, cost: 5 }),
      point({ day: D19, category: 'marketing', volume: 1, cost: 1 }),
    ];
    const res = await run();
    expect(res.chargedMicros).toBe(1_150_000);
    expect(await WhatsAppJointUsageModel.countDocuments({ day: D18 })).toBe(0);
  });

  it('PHONE points: two accounts on one WABA each pay for their own number; an unknown number is never guessed', async () => {
    const a = await account(100);
    const b = await account(100);
    await jointChannel(a._id, { displayPhoneNumber: `+${P1}` });
    await jointChannel(b._id, { displayPhoneNumber: `+${P2}` });
    points = [
      point({ category: 'marketing', volume: 2, cost: 2, phone: P1 }),
      point({ category: 'utility', volume: 3, cost: 0.345, phone: P2 }),
      // a number nobody held on D18 (several accounts on the WABA): that day is left as is
      point({ day: D18, category: 'marketing', volume: 7, cost: 7, phone: P3 }),
      point({ day: D18, category: 'marketing', volume: 1, cost: 1, phone: P1 }),
    ];
    const res = await run();
    expect(res).toMatchObject({ wabas: 1, charged: 2, failed: 0 });
    expect(await WhatsAppJointUsageModel.countDocuments({ day: D18 })).toBe(0);
    expect(pricing).toHaveBeenCalledTimes(1);
    expect(await balance(a._id)).toBe(100 * RUPEE - 2_300_000);
    // ₹0.345 × 1.15 = ₹0.39675 → ₹0.40
    expect(await balance(b._id)).toBe(100 * RUPEE - 400_000);
    expect(await platformAlerts()).toBe(1);
    // the alert rings once (not every hour)
    await run();
    expect(await platformAlerts()).toBe(1);
  });

  it('a number nobody holds goes to the only joint account on the WABA', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point({ category: 'marketing', volume: 1, cost: 1, phone: P3 })];
    expect((await run()).chargedMicros).toBe(1_150_000);
    expect(await platformAlerts()).toBe(0);
  });

  it('free customer-service / entry-point points add no volume and cost nothing', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [
      point({ category: 'marketing', volume: 1, cost: 1 }),
      point({ category: 'service', volume: 5, cost: 0, type: 'free_customer_service' }),
      point({ category: 'marketing', volume: 4, cost: 0, type: 'free_entry_point' }),
    ];
    const res = await run();
    expect(res.chargedMicros).toBe(1_150_000);
    expect(
      await WhatsAppJointUsageModel.findOne({ accountId: a._id, category: 'marketing' }).lean(),
    ).toMatchObject({ metaVolume: 1, outsideVolume: 1 });
    expect(await WhatsAppJointUsageModel.countDocuments({ category: 'service' })).toBe(0);
  });

  it('a held message counts as ours, and its later capture is not charged again', async () => {
    const a = await account(100);
    const ch = await jointChannel(a._id);
    const m = await sent(a._id, ch._id, { at: `${D19}T12:00:00Z`, status: 'held' });
    points = [point({ category: 'marketing', volume: 1, cost: 0.86 })];
    expect((await run()).charged).toBe(0);
    await MessageModel.updateOne(
      { _id: m._id },
      {
        $set: {
          'billing.status': 'captured',
          'billing.billable': true,
          'billing.pricingType': 'regular',
          'billing.at': new Date(`${D20}T08:00:00Z`),
        },
      },
    );
    expect((await run()).charged).toBe(0);
    expect(await ledger(a._id)).toHaveLength(0);
  });

  it("day boundary: sent 23:59:58, captured 00:00:03 counts on Meta's (send) day", async () => {
    const a = await account(100);
    const ch = await jointChannel(a._id);
    await sent(a._id, ch._id, { at: `${D18}T23:59:58Z`, billingAt: `${D19}T00:00:03Z` });
    points = [point({ day: D18, category: 'marketing', volume: 1, cost: 0.86 })];
    const res = await run();
    expect(res.charged).toBe(0);
    expect(await WhatsAppJointUsageModel.findOne({ day: D18 }).lean()).toMatchObject({
      metaVolume: 1,
      ourVolume: 1,
      outsideVolume: 0,
      targetMicros: 0,
    });
    expect(await WhatsAppJointUsageModel.findOne({ day: D19 }).lean()).toBeNull();
  });

  it('reversible: Meta raises the bill → the difference; lowers it → a correction credit', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point({ category: 'marketing', volume: 4, cost: 4 })];
    expect((await run()).chargedMicros).toBe(4_600_000);
    // a later fetch shows more → only the difference
    points = [point({ category: 'marketing', volume: 5, cost: 5 })];
    expect((await run()).chargedMicros).toBe(5_750_000 - 4_600_000);
    // Meta corrected it down → credit back the excess
    points = [point({ category: 'marketing', volume: 2, cost: 2 })];
    const down = await run();
    expect(down).toMatchObject({ charged: 0, refunded: 1, refundedMicros: 5_750_000 - 2_300_000 });
    expect(await balance(a._id)).toBe(100 * RUPEE - 2_300_000);
    const refund = (await ledger(a._id)).at(-1);
    expect(refund).toMatchObject({
      type: 'refund',
      direction: 'credit',
      amountMicros: 3_450_000,
      note: `WhatsApp Meta bill correction (${D19})`,
    });
    // gone from Meta's bill entirely → everything back, never more
    points = [];
    expect((await run()).refundedMicros).toBe(2_300_000);
    expect(await balance(a._id)).toBe(100 * RUPEE);
    // each correction gives back Meta cost and markup in the charge's proportion
    const entries = await ledger(a._id);
    const net = (field: 'metaCostMicros' | 'markupMicros') =>
      entries.reduce(
        (t, e) =>
          t +
          (e.direction === 'debit' ? 1 : -1) *
            ((e.breakdown as Record<string, number>)[field] ?? 0),
        0,
      );
    expect(net('metaCostMicros')).toBe(0);
    expect(net('markupMicros')).toBe(0);
    expect(entries.at(-1)?.breakdown).toMatchObject({
      metaCostMicros: 2_000_000,
      markupMicros: 300_000,
    });
    expect(
      await WhatsAppJointUsageModel.findOne({ accountId: a._id, day: D19 }).lean(),
    ).toMatchObject({ targetMicros: 0, recoveredMicros: 0, seq: 4 });
    expect((await run()).refunded).toBe(0);
    await expectWalletConsistent(a._id);
  });

  it('send time: queued 23:58, sent 00:03 counts on the day Meta accepted it', async () => {
    const a = await account(100);
    const ch = await jointChannel(a._id);
    await sent(a._id, ch._id, { at: `${D18}T23:58:00Z`, sentAt: `${D19}T00:03:00Z` });
    points = [point({ day: D19, category: 'marketing', volume: 1, cost: 0.86 })];
    expect((await run()).charged).toBe(0);
    expect(await WhatsAppJointUsageModel.findOne({ day: D19 }).lean()).toMatchObject({
      ourVolume: 1,
      outsideVolume: 0,
    });
  });

  it("nets the whole window: our surplus one day cancels Meta's excess the next", async () => {
    const a = await account(100);
    const ch = await jointChannel(a._id);
    // Meta counted one of our D18 sends on D19
    await sent(a._id, ch._id, { at: `${D18}T10:00:00Z` });
    await sent(a._id, ch._id, { at: `${D18}T23:59:59Z` });
    await sent(a._id, ch._id, { at: `${D19}T10:00:00Z` });
    points = [
      point({ day: D18, category: 'marketing', volume: 1, cost: 0.86 }),
      point({ day: D19, category: 'marketing', volume: 2, cost: 1.72 }),
    ];
    expect((await run()).charged).toBe(0);
    // one really outside message on top → charged once, on the day Meta's count beat ours
    points = [
      point({ day: D18, category: 'marketing', volume: 1, cost: 0.86 }),
      point({ day: D19, category: 'marketing', volume: 3, cost: 2.58 }),
    ];
    const res = await run();
    expect(res).toMatchObject({ charged: 1, chargedMicros: 990_000 });
    expect(await WhatsAppJointUsageModel.findOne({ day: D19 }).lean()).toMatchObject({
      outsideVolume: 1,
    });
  });

  it('4 closed days: a late charge on its send day stays covered; the day before is netting only', async () => {
    const a = await account(100);
    // shared 13 Dec → billed from 14 Dec; posted window 16–19 Dec, 15 Dec nets only
    const ch = await jointChannel(a._id, {}, { sharedAt: new Date('2026-12-13T08:00:00Z') });
    await sent(a._id, ch._id, {
      at: '2026-12-16T10:00:00Z',
      status: 'late_charged',
      billingAt: '2026-12-19T11:00:00Z',
    });
    points = [
      point({ day: '2026-12-15', category: 'utility', volume: 5, cost: 0.575 }),
      point({ day: '2026-12-16', category: 'marketing', volume: 1, cost: 0.86 }),
    ];
    const res = await run();
    expect(pricing.mock.calls[0]?.[2].start).toEqual(new Date('2026-12-15T00:00:00Z'));
    expect(res.charged).toBe(0);
    expect(await WhatsAppJointUsageModel.countDocuments({ day: '2026-12-15' })).toBe(0);
    expect(await WhatsAppJointUsageModel.findOne({ day: '2026-12-16' }).lean()).toMatchObject({
      ourVolume: 1,
      outsideVolume: 0,
    });
  });

  it('a number that moved to another account keeps each day with the account that held it', async () => {
    const a = await account(100);
    const b = await account(100);
    await jointChannel(a._id, {
      status: 'disconnected',
      tokenSealed: null,
      disconnectedAt: new Date(`${D18}T12:00:00Z`),
    });
    await jointChannel(b._id, { connectedAt: new Date(`${D19}T08:00:00Z`) });
    points = [
      point({ day: D18, category: 'marketing', volume: 1, cost: 1 }),
      point({ day: D19, category: 'marketing', volume: 2, cost: 2 }),
    ];
    const first = await run();
    expect(first).toMatchObject({ charged: 2, refunded: 0, failed: 0 });
    expect(await balance(a._id)).toBe(100 * RUPEE - 1_150_000);
    expect(await balance(b._id)).toBe(100 * RUPEE - 2_300_000);
    // later runs never refund A's day
    const again = await run();
    expect(again).toMatchObject({ charged: 0, refunded: 0 });
    expect(await balance(a._id)).toBe(100 * RUPEE - 1_150_000);
  });

  it('spend reports net the corrections: usage chart, wallet spend and margin agree', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point({ category: 'marketing', volume: 4, cost: 4 })];
    await run();
    points = [point({ category: 'marketing', volume: 2, cost: 2 })];
    await run();
    const today = new Date().toISOString().slice(0, 10);
    const usage = await getUsage({ auth: { accountId: a._id.toString() } } as never, {
      from: today,
      to: today,
    });
    const wallet = await WalletModel.findOne({ accountId: a._id }).lean();
    expect(usage.totals.whatsappMicros).toBe(2_300_000);
    expect(wallet?.spend.whatsappMicros).toBe(2_300_000);
    // analytics: the correction is negative WhatsApp spend
    const refund = (await ledger(a._id)).find((e) => e.type === 'refund');
    const rows = ledgerRows(refund as never, 'UTC', []);
    expect(rows[0]?.counters).toMatchObject({ spend_whatsapp_charge: -2_300_000 });
    const margin = await marginReport(today.slice(0, 7), a._id.toString());
    expect(margin).toEqual([
      expect.objectContaining({ category: 'marketing', messages: 0, billedMicros: 2_300_000 }),
    ]);
  });

  it('crash-safe: the ledger entry and the usage row commit together (a failed row write posts nothing)', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point({ category: 'utility', volume: 2, cost: 1 })];
    // another writer inserted the row after we read "no row": our insert collides
    await WhatsAppJointUsageModel.create({
      accountId: a._id,
      wabaId: WABA,
      day: D19,
      category: 'utility',
      lastFetchedAt: NOW,
    });
    const spy = vi.spyOn(WhatsAppJointUsageModel, 'findOne');
    spy.mockReturnValueOnce({ lean: () => Promise.resolve(null) } as never);
    const first = await run();
    expect(first).toMatchObject({ charged: 0, failed: 1 });
    expect(await ledger(a._id)).toHaveLength(0);
    expect(await balance(a._id)).toBe(100 * RUPEE);
    spy.mockRestore();
    expect((await run()).chargedMicros).toBe(1_150_000);
    expect(await ledger(a._id)).toHaveLength(1);
    // recovered comes from the ledger, not the row: a lost row counter never double-charges
    await WhatsAppJointUsageModel.updateMany({}, { $set: { recoveredMicros: 0 } });
    expect((await run()).charged).toBe(0);
    await expectWalletConsistent(a._id);
  });

  it('fixed-price accounts: the fixed price × the outside volume', async () => {
    const a = await account(100, { markupBps: null, fixedPrices: { marketing: 900_000 } });
    const ch = await jointChannel(a._id);
    await sent(a._id, ch._id, { at: `${D19}T10:00:00Z` });
    points = [point({ category: 'marketing', volume: 3, cost: 2.1 })];
    expect((await run()).chargedMicros).toBe(1_800_000);
  });

  it('the bell names the day of messages sent outside NotifyNow', async () => {
    const t = await createTestAccount();
    await t.addUser('owner');
    await credit({
      accountId: t.account._id,
      type: 'topup',
      amountMicros: 1,
      ref: { type: 'manual', id: 'seed' },
      idempotencyKey: 'js-seed-negative',
    });
    await jointChannel(t.account._id);
    points = [point({ category: 'marketing', volume: 1, cost: 1 })];
    await run();
    expect(await balance(t.account._id)).toBeLessThan(0);
    await expectWalletConsistent(t.account._id);
    const bell = await NotificationModel.findOne({
      accountId: t.account._id,
      type: 'wallet.whatsapp_late_charge',
    }).lean();
    expect(bell?.body).toContain(`weren't sent through NotifyNow (${D19})`);
    // nothing outside → no bell
    await NotificationModel.deleteMany({ accountId: t.account._id });
    await run();
    expect(await NotificationModel.countDocuments({ accountId: t.account._id })).toBe(0);
  });

  it('a WABA not billed in INR, or an unreadable cost: skipped (no charge) and support alerted', async () => {
    const a = await account(100);
    await jointChannel(a._id, { wabaCurrency: 'USD' });
    points = [point({ category: 'marketing', volume: 1, cost: 1 })];
    expect((await run()).charged).toBe(0);
    expect(pricing).not.toHaveBeenCalled();
    expect(await platformAlerts()).toBe(1);
    await WhatsAppChannelModel.deleteMany({});
    await NotificationModel.deleteMany({ type: 'whatsapp.joint_credit_line_failed' });
    await jointChannel(a._id);
    points = [point({ category: 'marketing', volume: 1, cost: Number.NaN })];
    expect((await run()).charged).toBe(0);
    expect(await platformAlerts()).toBe(1);
    expect(await ledger(a._id)).toHaveLength(0);
  });

  it('picks WABAs by relay; never-shared lines bill nothing (alert if Meta bills); a disconnected number alerts once', async () => {
    const a = await account(100);
    await jointChannel(
      a._id,
      {},
      { status: 'failed', sharedAt: null, relayedAt: new Date(`${D18}T09:00:00Z`) },
    );
    points = [point({ category: 'marketing', volume: 2, cost: 2 })];
    expect((await run()).charged).toBe(0);
    expect(await platformAlerts()).toBe(1);
    expect(await ledger(a._id)).toHaveLength(0);

    await WhatsAppChannelModel.deleteMany({});
    await NotificationModel.deleteMany({ type: 'whatsapp.joint_credit_line_failed' });
    const b = await account(100);
    await jointChannel(b._id, { status: 'disconnected', tokenSealed: null });
    await jointChannel(b._id, { displayPhoneNumber: `+${P1}` }, { status: 'suspended' });
    points = [point({ category: 'marketing', volume: 1, cost: 1 })];
    const res = await run();
    expect(res).toMatchObject({ failed: 0, chargedMicros: 1_150_000 });
    await run();
    expect(await platformAlerts()).toBe(1);
  });

  it('skips non-JS, pending and managed numbers; Meta errors are counted', async () => {
    const a = await account(100);
    await insertChannel({ accountId: a._id, tokenSealed: sealSecret(w.ctx, 'x') });
    await insertChannel({
      accountId: a._id,
      provider: 'pinnacle',
      creditLine: { status: 'partner_active' },
    } as never);
    await jointChannel(a._id, {}, { status: 'pending_share', sharedAt: null });
    points = [point({ category: 'marketing', volume: 1, cost: 1 })];
    expect(await run()).toMatchObject({ wabas: 0, charged: 0 });
    expect(pricing).not.toHaveBeenCalled();
    const b = await account(100);
    await jointChannel(b._id);
    pricing.mockRejectedValueOnce(new Error('meta down'));
    expect((await run()).failed).toBe(1);
  });

  it('an atomic SET NX gate runs it every usageEveryHours; a held run lock skips', async () => {
    expect((await runJointUsage(ctx(), { now: NOW })).skipped).toBeUndefined();
    expect(await w.redis.pttl(JOINT_USAGE_GATE_KEY)).toBeGreaterThan(5 * 3_600_000);
    expect((await runJointUsage(ctx(), { now: new Date(NOW.getTime() + 3_600_000) })).skipped).toBe(
      'not_due',
    );
    await w.redis.del(JOINT_USAGE_GATE_KEY);
    await w.redis.set(JOINT_USAGE_LOCK_KEY, '1', 'PX', 60_000);
    expect((await run()).skipped).toBe('running');
    await w.redis.del(JOINT_USAGE_LOCK_KEY);
    expect((await run()).skipped).toBeUndefined();
    expect(await w.redis.exists(JOINT_USAGE_LOCK_KEY)).toBe(0);
  });

  it('token locks: only the holder releases (an expired lock taken again stays)', async () => {
    const mine = await takeJointLock(w.redis, 'wa:joint:test-lock', 60_000);
    expect(mine).not.toBeNull();
    expect(await takeJointLock(w.redis, 'wa:joint:test-lock', 60_000)).toBeNull();
    // ours expired and another worker took it
    await w.redis.set('wa:joint:test-lock', 'someone-else', 'PX', 60_000);
    await releaseJointLock(w.redis, mine!);
    expect(await w.redis.get('wa:joint:test-lock')).toBe('someone-else');
    await w.redis.del('wa:joint:test-lock');
  });

  it('superadmin report: rows with account names + totals; bad ranges refused', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point({ category: 'marketing', volume: 2, cost: 2 })];
    await run();
    const report = await jointUsageReport({ accountId: a._id.toString() }, NOW);
    expect(report.rows).toEqual([
      expect.objectContaining({
        accountId: a._id.toString(),
        accountName: a.name,
        day: D19,
        category: 'marketing',
        metaVolume: 2,
        ourVolume: 0,
        outsideVolume: 2,
        metaCostMicros: 2_000_000,
        capturedMicros: 0,
        targetMicros: 2_300_000,
        recoveredMicros: 2_300_000,
      }),
    ]);
    expect(report.totals).toEqual({
      metaCostMicros: 2_000_000,
      capturedMicros: 0,
      recoveredMicros: 2_300_000,
    });
    await expect(jointUsageReport({ from: '2026-01-01', to: '2026-12-01' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(jointUsageReport({ from: '2026-02-01', to: '2026-01-01' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });
});
