import { Types } from 'mongoose';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { credit } from '../../src/core/billing/engine';
import type { MetaPricingPoint } from '../../src/core/meta';
import { AccountModel } from '../../src/db/models/account.model';
import { LedgerEntryModel } from '../../src/db/models/ledger-entry.model';
import { MessageModel } from '../../src/db/models/message.model';
import { NotificationModel } from '../../src/db/models/notification.model';
import { WalletModel } from '../../src/db/models/wallet.model';
import { WhatsAppChannelModel } from '../../src/db/models/whatsapp-channel.model';
import { WhatsAppJointUsageModel } from '../../src/db/models/whatsapp-joint-usage.model';
import { sealSecret, type WhatsAppContext } from '../../src/modules/whatsapp/context';
import {
  JOINT_USAGE_LAST_RUN_KEY,
  jointUsageReport,
  runJointUsage,
  uncoveredPrice,
} from '../../src/modules/whatsapp-billing/joint-usage';
import { invalidateWhatsAppPricingCache } from '../../src/modules/whatsapp-billing/pricing.service';
import { createTestAccount } from '../helpers/auth';
import { expectWalletConsistent } from '../helpers/billing';
import { useTestDb } from '../helpers/db';
import { insertChannel, useWhatsAppWorld } from '../helpers/whatsapp';

useTestDb();
const w = useWhatsAppWorld();

const RUPEE = 1_000_000;
const today = () => new Date().toISOString().slice(0, 10);
const startOfToday = () => new Date(`${today()}T00:00:00Z`);

let points: MetaPricingPoint[] = [];
const pricing = vi.fn(() => Promise.resolve(points));
const ctx = (): WhatsAppContext => ({
  ...w.ctx,
  meta: { ...w.fake, getPricingAnalytics: pricing },
});
const point = (category: string, volume: number, cost: number): MetaPricingPoint => ({
  start: startOfToday(),
  end: new Date(startOfToday().getTime() + 86_400_000),
  country: 'IN',
  category: category.toUpperCase(),
  pricingType: 'REGULAR',
  tier: null,
  volume,
  cost,
});

let n = 0;
const account = async (rupees: number, whatsappBilling: Record<string, unknown> | null = null) => {
  n += 1;
  const a = await AccountModel.create({
    name: `JS usage ${String(n)}`,
    slug: `js-usage-${String(n)}-${String(Date.now())}`,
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
const jointChannel = (accountId: Types.ObjectId, over: Record<string, unknown> = {}) =>
  insertChannel({
    accountId,
    tokenSealed: sealSecret(w.ctx, 'fake_tok_js'),
    creditLine: {
      status: 'attached',
      via: 'pinnacle_joint',
      allocationConfigId: null,
      error: null,
      at: new Date(),
      sharedAt: new Date(),
    },
    ...over,
  } as never);
/** One of our captured messages (Meta cost `metaCost`) on a channel today. */
const captured = (accountId: Types.ObjectId, channelId: Types.ObjectId, metaCost: number) =>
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
    at: new Date(),
    billing: {
      payer: 'platform',
      market: 'IN',
      category: 'marketing',
      estimateMicros: metaCost * 2,
      priceMicros: metaCost * 2,
      metaCostMicros: metaCost,
      holdId: null,
      status: 'captured',
      at: new Date(),
    },
  });
const balance = async (accountId: Types.ObjectId) =>
  (await WalletModel.findOne({ accountId }).lean())?.balanceMicros ?? 0;
const run = () => runJointUsage(ctx(), { force: true });

beforeEach(async () => {
  points = [];
  pricing.mockClear();
  invalidateWhatsAppPricingCache();
  await WhatsAppJointUsageModel.deleteMany({});
  await WhatsAppChannelModel.deleteMany({});
  await w.redis.del(JOINT_USAGE_LAST_RUN_KEY);
});

describe('outside-platform usage → wallet (JS)', () => {
  it('charges only what our messages did not cover, at the markup; a rerun charges nothing', async () => {
    const a = await account(100);
    const ch = await jointChannel(a._id);
    await captured(a._id, ch._id, 800_000);
    // Meta billed ₹3.00 of marketing today; we captured ₹0.80 of Meta cost
    points = [point('marketing', 4, 3)];
    const first = await run();
    expect(first).toMatchObject({ wabas: 1, rows: 1, charged: 1, failed: 0 });
    // (3.00 − 0.80) × 1.15 = ₹2.53
    expect(first.chargedMicros).toBe(2_530_000);
    expect(await balance(a._id)).toBe(100 * RUPEE - 2_530_000);
    const row = await WhatsAppJointUsageModel.findOne({ accountId: a._id }).lean();
    expect(row).toMatchObject({
      wabaId: ch.wabaId,
      day: today(),
      category: 'marketing',
      metaVolume: 4,
      metaCostMicros: 3_000_000,
      capturedMicros: 800_000,
      recoveredMicros: 2_530_000,
    });
    const entry = await LedgerEntryModel.findOne({
      accountId: a._id,
      type: 'whatsapp_charge',
    }).lean();
    expect(entry).toMatchObject({
      status: 'captured',
      amountMicros: 2_530_000,
      note: `WhatsApp messages sent outside NotifyNow (Meta bill, ${today()})`,
      breakdown: {
        kind: 'whatsapp',
        waCategory: 'marketing',
        metaCostMicros: 2_200_000,
        markupMicros: 330_000,
      },
    });
    // same bill again → nothing more
    expect((await run()).charged).toBe(0);
    expect(await balance(a._id)).toBe(100 * RUPEE - 2_530_000);
    // Meta's bill grows → only the difference
    points = [point('marketing', 5, 4)];
    const third = await run();
    expect(third.chargedMicros).toBe(3_680_000 - 2_530_000);
    // the bill goes down → never refunded
    points = [point('marketing', 5, 1)];
    expect((await run()).charged).toBe(0);
    expect(await balance(a._id)).toBe(100 * RUPEE - 3_680_000);
    await expectWalletConsistent(a._id);
  });

  it('the same charge key never charges twice (a crash between charge and row update)', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point('utility', 2, 1)];
    await run();
    // the row lost its update: the rerun replays the same key
    await WhatsAppJointUsageModel.updateMany({}, { $set: { recoveredMicros: 0 } });
    expect((await run()).charged).toBe(0);
    expect(
      await LedgerEntryModel.countDocuments({ accountId: a._id, type: 'whatsapp_charge' }),
    ).toBe(1);
  });

  it('fixed-price accounts: the fixed price × the uncovered volume', async () => {
    const a = await account(100, { markupBps: null, fixedPrices: { marketing: 900_000 } });
    const ch = await jointChannel(a._id);
    await captured(a._id, ch._id, 700_000);
    points = [point('marketing', 3, 2.1)];
    // 2 messages not covered × ₹0.90
    expect((await run()).chargedMicros).toBe(1_800_000);
  });

  it('a wallet below zero gets the late-charge bell', async () => {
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
    points = [point('marketing', 1, 1)];
    await run();
    expect(await balance(t.account._id)).toBeLessThan(0);
    await expectWalletConsistent(t.account._id);
    expect(
      await NotificationModel.countDocuments({
        accountId: t.account._id,
        type: 'wallet.whatsapp_late_charge',
      }),
    ).toBe(1);
  });

  it('skips non-JS, not-yet-shared and managed numbers; Meta errors are counted', async () => {
    const a = await account(100);
    await insertChannel({ accountId: a._id, tokenSealed: sealSecret(w.ctx, 'x') });
    await insertChannel({
      accountId: a._id,
      provider: 'pinnacle',
      creditLine: { status: 'partner_active' },
    } as never);
    await jointChannel(a._id, {
      creditLine: { status: 'pending_share', via: 'pinnacle_joint', sharedAt: null },
    });
    points = [point('marketing', 1, 1)];
    expect(await run()).toMatchObject({ wabas: 0, charged: 0 });
    expect(pricing).not.toHaveBeenCalled();
    const b = await account(100);
    await jointChannel(b._id);
    pricing.mockRejectedValueOnce(new Error('meta down'));
    expect((await run()).failed).toBe(1);
  });

  it('runs every usageEveryHours (the hourly schedule skips until due)', async () => {
    const now = new Date();
    await runJointUsage(ctx(), { now });
    expect((await runJointUsage(ctx(), { now: new Date(now.getTime() + 3_600_000) })).skipped).toBe(
      'not_due',
    );
    expect(
      (await runJointUsage(ctx(), { now: new Date(now.getTime() + 6 * 3_600_000) })).skipped,
    ).toBeUndefined();
  });

  it('price helper: nothing uncovered → 0; markup rounds up to the paisa', () => {
    expect(
      uncoveredPrice({
        uncoveredMicros: 0,
        uncoveredVolume: 3,
        markupBps: 1500,
        fixedPriceMicros: 1,
      }),
    ).toBe(0);
    expect(
      uncoveredPrice({
        uncoveredMicros: 1,
        uncoveredVolume: 1,
        markupBps: 1500,
        fixedPriceMicros: null,
      }),
    ).toBe(10_000);
  });

  it('superadmin report: rows with account names + totals; ranges over 92 days refused', async () => {
    const a = await account(100);
    await jointChannel(a._id);
    points = [point('marketing', 2, 2)];
    await run();
    const report = await jointUsageReport({ accountId: a._id.toString() });
    expect(report.rows).toEqual([
      expect.objectContaining({
        accountId: a._id.toString(),
        accountName: a.name,
        day: today(),
        category: 'marketing',
        metaVolume: 2,
        metaCostMicros: 2_000_000,
        capturedMicros: 0,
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
