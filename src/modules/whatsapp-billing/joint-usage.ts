import { Types, type ClientSession } from 'mongoose';

import { WHATSAPP_JOINT_LIMITS } from '../../config/limits';
import {
  JOINT_USAGE_REF_PREFIX,
  ledgerNetByRef,
  postWhatsAppOutsideUsage,
  type LedgerRef,
} from '../../core/billing/engine';
import { ceilToPaise, isRegularPoint, metaCostToMicros } from '../../core/billing/whatsapp';
import { isMetaApiError } from '../../core/meta';
import { AccountModel } from '../../db/models/account.model';
import { MessageModel } from '../../db/models/message.model';
import {
  BILLING_DAILY_CATEGORIES,
  type BillingDailyCategory,
} from '../../db/models/whatsapp-billing-daily.model';
import {
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../db/models/whatsapp-channel.model';
import { WhatsAppJointUsageModel } from '../../db/models/whatsapp-joint-usage.model';
import { ConflictError, ValidationError } from '../../shared/errors/app-error';
import { getLogger } from '../../shared/logger';
import { BPS_SCALE, ceilDiv, formatInr } from '../../shared/money';
import { notify } from '../notifications/notifications.service';
import { TEMPLATE_NOTIFICATIONS } from '../templates/notification-types';
import { openSecret, type WhatsAppContext } from '../whatsapp/context';
import { alertJointOnce } from '../whatsapp/joint-alerts';
import { releaseJointLock, takeJointLock } from '../whatsapp/joint-locks';
import { getJointSolutionSettings } from '../whatsapp/joint-solution-config';

import { accountWhatsAppPricing, whatsAppBillingSettings } from './pricing.service';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY_SECONDS = 86_400;
/** Set for `usageEveryHours` (SET NX PX) — the hourly schedule skips while it lasts. */
export const JOINT_USAGE_GATE_KEY = 'wa:joint-usage:gate';
/** One run at a time (SET NX PX; deleted at the end, expires if the worker dies). */
export const JOINT_USAGE_LOCK_KEY = 'wa:joint-usage:lock';
/** No new WABA after this; one WABA in flight then finishes well inside the lock's TTL. */
const RUN_BUDGET_MS = 40 * MINUTE;
const RUN_LOCK_MS = 60 * MINUTE;

const dayOf = (d: Date | number) => new Date(d).toISOString().slice(0, 10);
const midnight = (t: number) => Math.floor(t / DAY) * DAY;
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');
const asCategory = (c: string | null | undefined): BillingDailyCategory | null =>
  c && (BILLING_DAILY_CATEGORIES as readonly string[]).includes(c.toLowerCase())
    ? (c.toLowerCase() as BillingDailyCategory)
    : null;
/** Account fixed prices are per our 4 categories. */
const FIXED_KEY: Record<
  BillingDailyCategory,
  'marketing' | 'utility' | 'authentication' | 'service'
> = {
  marketing: 'marketing',
  marketing_lite: 'marketing',
  utility: 'utility',
  authentication: 'authentication',
  authentication_international: 'authentication',
  service: 'service',
};

export interface JointUsageResult {
  skipped?: 'not_due' | 'running';
  wabas: number;
  rows: number;
  charged: number;
  chargedMicros: number;
  refunded: number;
  refundedMicros: number;
  failed: number;
  alerts: number;
}

type CategoryCount = Map<BillingDailyCategory, number>;

/**
 * Meta's paid volume our messages don't explain, per category. Volumes (not costs) are
 * compared, so rate-card drift or Meta re-categorising one of our messages is never billed
 * as "outside": the day's total excess (Meta − ours, ≤ 0 → nothing) is split over the
 * categories with a positive excess, in proportion, whole messages (largest remainder).
 */
export const outsideVolumes = (meta: CategoryCount, ours: CategoryCount): CategoryCount => {
  const cats = BILLING_DAILY_CATEGORIES.filter((c) => meta.has(c) || ours.has(c));
  const out: CategoryCount = new Map(cats.map((c) => [c, 0]));
  const sum = (m: CategoryCount) => cats.reduce((t, c) => t + (m.get(c) ?? 0), 0);
  const total = sum(meta) - sum(ours);
  if (total <= 0) return out;
  const excess = cats.map((c) => ({ c, e: Math.max(0, (meta.get(c) ?? 0) - (ours.get(c) ?? 0)) }));
  const positive = excess.reduce((t, x) => t + x.e, 0);
  // positive ≥ total > 0 (the positive parts are at least the net)
  const shares = excess.map((x) => ({
    ...x,
    whole: Math.floor((x.e * total) / positive),
    rest: (x.e * total) % positive,
  }));
  let left = total - shares.reduce((t, x) => t + x.whole, 0);
  for (const x of [...shares].sort((a, b) => b.rest - a.rest || b.e - a.e)) {
    if (left <= 0) break;
    if (x.rest > 0) {
      x.whole += 1;
      left -= 1;
    }
  }
  for (const x of shares) out.set(x.c, x.whole);
  return out;
};

/**
 * The price of `outsideVolume` messages: Meta's per-message cost of that category and day
 * (from Meta's points) × (1 + markup), or the account's fixed price × the volume.
 */
export const outsidePrice = (input: {
  outsideVolume: number;
  metaVolume: number;
  metaCostMicros: number;
  markupBps: number;
  fixedPriceMicros: number | null | undefined;
}): { priceMicros: number; metaPartMicros: number } => {
  if (input.outsideVolume <= 0 || input.metaVolume <= 0)
    return { priceMicros: 0, metaPartMicros: 0 };
  const metaPartMicros = Math.round(
    (input.metaCostMicros * Math.min(input.outsideVolume, input.metaVolume)) / input.metaVolume,
  );
  if (input.fixedPriceMicros !== undefined && input.fixedPriceMicros !== null) {
    return {
      priceMicros: ceilToPaise(Math.max(0, input.fixedPriceMicros) * input.outsideVolume),
      metaPartMicros,
    };
  }
  return {
    priceMicros: ceilToPaise(
      ceilDiv(metaPartMicros * (BPS_SCALE + Math.max(0, input.markupBps)), BPS_SCALE),
    ),
    metaPartMicros,
  };
};

const outsideBell = async (
  accountId: Types.ObjectId,
  days: string[],
  amountMicros: number,
  balanceMicros: number,
) => {
  const spec = TEMPLATE_NOTIFICATIONS['wallet.whatsapp_late_charge'];
  const when = [...new Set(days)].sort().join(', ');
  await notify({
    accountId,
    permission: 'wallet.topup',
    type: 'wallet.whatsapp_late_charge',
    title: 'WhatsApp messages sent outside NotifyNow charged',
    body: `Meta billed WhatsApp messages that weren't sent through NotifyNow (${when}): ${formatInr(amountMicros)} was charged to your wallet.${balanceMicros < 0 ? ' Your balance is below zero — add money to keep sending.' : ''}`,
    link: spec.link(),
  }).catch(() => 0);
};

interface MetaCell {
  volume: number;
  micros: number;
}

interface JointAccount {
  accountId: Types.ObjectId;
  /** First billable UTC midnight (the day after the earliest share); null → none yet. */
  billFrom: number | null;
  channelIds: Types.ObjectId[];
  /** day → category → Meta's REGULAR volume / cost of this account's numbers. */
  meta: Map<string, Map<BillingDailyCategory, MetaCell>>;
}

/**
 * JS `billing.whatsapp_joint_usage` (plan "Bill fetch → wallet"): for every WABA with a
 * relayed Joint Solution credit line, Meta's `pricing_analytics` (PHONE dimension, REGULAR
 * points) of the closed UTC days since the day after the share, attributed to accounts by
 * number, minus the messages NotifyNow sent (charged per message) → the outside volume at
 * the account's price. Each (account, WABA, day, category) row converges on its target:
 * a charge when it grows, a "WhatsApp Meta bill correction" credit when Meta lowers it.
 * Runs hourly; works every `usageEveryHours` (atomic SET NX gate) or always with `force`.
 */
export const runJointUsage = async (
  wa: WhatsAppContext,
  options: { now?: Date; force?: boolean } = {},
): Promise<JointUsageResult> => {
  const now = options.now ?? new Date();
  const result: JointUsageResult = {
    wabas: 0,
    rows: 0,
    charged: 0,
    chargedMicros: 0,
    refunded: 0,
    refundedMicros: 0,
    failed: 0,
    alerts: 0,
  };
  const settings = await getJointSolutionSettings();
  if (!options.force) {
    // 5 minutes of slack: an hourly schedule meets "every 6 hours" on the hour
    const gateMs = Math.max(MINUTE, settings.usageEveryHours * HOUR - 5 * MINUTE);
    const gate = await wa.redis
      .set(JOINT_USAGE_GATE_KEY, String(now.getTime()), 'PX', gateMs, 'NX')
      .catch(() => 'OK');
    if (gate !== 'OK') return { ...result, skipped: 'not_due' };
  }
  const lock = await takeJointLock(wa.redis, JOINT_USAGE_LOCK_KEY, RUN_LOCK_MS);
  if (!lock) return { ...result, skipped: 'running' };
  try {
    await runLocked(wa, now, result, Date.now() + RUN_BUDGET_MS);
  } finally {
    await releaseJointLock(wa.redis, lock);
  }
  getLogger().info({ ...result }, 'whatsapp joint usage: done');
  return result;
};

const alert = async (
  wa: WhatsAppContext,
  result: JointUsageResult,
  input: Parameters<typeof alertJointOnce>[1],
) => {
  if (await alertJointOnce(wa, { link: '/admin/whatsapp', ...input })) result.alerts += 1;
};

const runLocked = async (
  wa: WhatsAppContext,
  now: Date,
  result: JointUsageResult,
  deadline: number,
) => {
  const today = midnight(now.getTime());
  // PN: managed numbers are billed by the partner; non-JS numbers by the nightly reconcile
  const joint = await WhatsAppChannelModel.find({
    'creditLine.via': 'pinnacle_joint',
    'creditLine.relayedAt': { $ne: null },
    'creditLine.status': { $in: ['attached', 'suspended', 'failed'] },
    provider: { $ne: 'pinnacle' },
  })
    .select('+tokenSealed')
    .sort({ updatedAt: -1 })
    .lean<WhatsAppChannelDoc[]>();
  const byWaba = new Map<string, WhatsAppChannelDoc[]>();
  for (const c of joint) byWaba.set(c.wabaId, [...(byWaba.get(c.wabaId) ?? []), c]);
  result.wabas = byWaba.size;
  const platform = await whatsAppBillingSettings();
  for (const [wabaId, list] of byWaba) {
    if (Date.now() > deadline) break; // the rest on the next run
    try {
      await billWaba(wa, { wabaId, list, now, today, markupBps: platform.markupBps }, result);
    } catch (err) {
      result.failed += 1;
      getLogger().warn(
        {
          wabaId,
          code: isMetaApiError(err) ? err.code : ((err as { code?: unknown }).code ?? null),
          errName: (err as Error).name,
        },
        'whatsapp joint usage: failed for a WABA',
      );
    }
  }
};

/** One of our numbers on the WABA, with when it held its number (for PHONE attribution). */
type OurRow = Pick<
  WhatsAppChannelDoc,
  | '_id'
  | 'accountId'
  | 'phoneNumberId'
  | 'displayPhoneNumber'
  | 'connectedAt'
  | 'createdAt'
  | 'disconnectedAt'
  | 'deletedAt'
>;

/** The row held its number on the UTC day starting at `dayStart`. */
const heldOn = (row: OurRow, dayStart: number) => {
  const from = new Date(row.connectedAt ?? row.createdAt).getTime();
  const gone = (d: Date | null | undefined) => Boolean(d) && new Date(d!).getTime() < dayStart;
  return from < dayStart + DAY && !gone(row.disconnectedAt) && !gone(row.deletedAt);
};

/**
 * The account a point belongs to: string = an account; null = two accounts held the number
 * that day; undefined = none of our rows held it. Only rows that held the number on the
 * point's day count, so a number that moved to another account never takes the earlier
 * account's days with it (and never refunds them).
 */
const ownerOf = (phone: string | null, dayStart: number, rows: OurRow[]) => {
  const key = digits(phone);
  if (!key) return undefined;
  const owners = new Set(
    rows
      .filter((r) => digits(r.phoneNumberId) === key || digits(r.displayPhoneNumber) === key)
      .filter((r) => heldOn(r, dayStart))
      .map((r) => r.accountId.toString()),
  );
  if (owners.size === 0) return undefined;
  return owners.size === 1 ? [...owners][0] : null;
};

/** Splits `total` over `weights` in proportion, whole units (largest remainder). */
const spread = <K>(total: number, weights: Map<K, number>): Map<K, number> => {
  const out = new Map<K, number>([...weights.keys()].map((k) => [k, 0]));
  const sum = [...weights.values()].reduce((t, w) => t + Math.max(0, w), 0);
  if (total <= 0 || sum <= 0) return out;
  const parts = [...weights].map(([k, w]) => {
    const scaled = Math.max(0, w) * total;
    return { k, w: Math.max(0, w), whole: Math.floor(scaled / sum), rest: scaled % sum };
  });
  let left = total - parts.reduce((t, x) => t + x.whole, 0);
  for (const x of [...parts].sort((a, b) => b.rest - a.rest || b.w - a.w)) {
    if (left <= 0) break;
    if (x.rest > 0) {
      x.whole += 1;
      left -= 1;
    }
  }
  for (const x of parts) out.set(x.k, x.whole);
  return out;
};

const billWaba = async (
  wa: WhatsAppContext,
  input: {
    wabaId: string;
    list: WhatsAppChannelDoc[];
    now: Date;
    today: number;
    markupBps: number;
  },
  result: JointUsageResult,
) => {
  const { wabaId, list, now, today } = input;
  // closed days billed (late charges after the 72 h reaper still land inside) …
  const postStart = today - WHATSAPP_JOINT_LIMITS.usageLookbackDays * DAY;
  // … netted with one more day before them (our send vs Meta's day across midnight)
  const netStart = postStart - DAY;
  // a disconnected number can't read the bill, but Pinnacle's line stays on its WABA
  for (const c of list) {
    if (c.status === 'disconnected' || !c.tokenSealed) {
      await alert(wa, result, {
        key: `usage-disconnected:${c._id.toString()}`,
        ttlSeconds: 30 * DAY_SECONDS,
        title: "Pinnacle's credit line is still on a disconnected number's WABA",
        body: `${c.displayPhoneNumber ?? c.label} (WABA ${wabaId}) is disconnected, but the Joint Solution credit line is still on its WhatsApp account, so Meta may keep billing it. Ask Pinnacle to remove the line if the customer left.`,
      });
    }
  }
  const reader = list.find((c) => c.status !== 'disconnected' && c.tokenSealed);
  if (!reader?.tokenSealed) return;
  const token = openSecret(wa, reader.tokenSealed);

  const accounts = new Map<string, JointAccount>();
  for (const c of list) {
    const k = c.accountId.toString();
    const a = accounts.get(k) ?? {
      accountId: c.accountId,
      billFrom: null,
      channelIds: [],
      meta: new Map(),
    };
    const shared = c.creditLine.sharedAt;
    if (shared) {
      // the share day itself was paid elsewhere: bill from the next UTC midnight
      const from = midnight(new Date(shared).getTime()) + DAY;
      a.billFrom = a.billFrom === null ? from : Math.min(a.billFrom, from);
    }
    accounts.set(k, a);
  }
  const ours = await WhatsAppChannelModel.find({ wabaId })
    .select({
      accountId: 1,
      phoneNumberId: 1,
      displayPhoneNumber: 1,
      connectedAt: 1,
      createdAt: 1,
      disconnectedAt: 1,
      deletedAt: 1,
    })
    .lean<OurRow[]>();
  for (const c of ours) accounts.get(c.accountId.toString())?.channelIds.push(c._id);

  const billFroms = [...accounts.values()]
    .map((a) => a.billFrom)
    .filter((t): t is number => t !== null);
  if (!billFroms.length) {
    // relayed but never shared: nothing is billable — Meta billing it anyway is a surprise
    const relayed = Math.min(
      ...list.map((c) => new Date(c.creditLine.relayedAt ?? input.now).getTime()),
    );
    const start = Math.max(postStart, midnight(relayed));
    if (start >= now.getTime()) return;
    const points = await wa.meta.getPricingAnalytics(token, wabaId, {
      start: new Date(start),
      end: now,
    });
    const volume = points
      .filter((p) => isRegularPoint(p.pricingType) && p.end.getTime() > relayed)
      .reduce((t, p) => t + p.volume, 0);
    if (volume > 0) {
      await alert(wa, result, {
        key: `usage-unshared:${wabaId}`,
        ttlSeconds: DAY_SECONDS,
        title: 'Meta bills a WABA whose Joint Solution line was never shared',
        body: `WABA ${wabaId}: Meta shows ${String(volume)} paid WhatsApp messages since the credit line was relayed, but the share never completed — nothing was charged. Check the number in Superadmin.`,
      });
    }
    return;
  }
  const start = Math.max(netStart, Math.min(...billFroms));
  if (Math.max(start, postStart) >= today) return; // only closed UTC days are billed

  // meta-only: joint numbers are Meta-direct (managed numbers are filtered out above)
  const currency = reader.wabaCurrency ?? (await wa.meta.getWaba(token, wabaId)).currency;
  if (currency !== 'INR') {
    await alert(wa, result, {
      key: `usage-currency:${wabaId}`,
      ttlSeconds: 7 * DAY_SECONDS,
      title: "A Joint Solution WABA isn't billed in INR",
      body: `WABA ${wabaId} reports its Meta bill in ${currency ?? 'an unknown currency'}; the usage job only charges INR bills, so nothing was charged. Bill it by hand.`,
    });
    return;
  }

  const points = await wa.meta.getPricingAnalytics(token, wabaId, {
    start: new Date(start),
    end: new Date(today),
  });
  const single = accounts.size === 1 ? [...accounts.values()][0] : undefined;
  const unattributed = new Map<string, number>();
  let badCosts = 0;
  for (const p of points) {
    // free customer-service / entry-point points carry no cost and add no volume
    if (!isRegularPoint(p.pricingType) || p.volume <= 0) continue;
    const category = asCategory(p.category);
    if (!category) continue;
    const t = midnight(p.start.getTime());
    if (t < start || t >= today) continue;
    const micros = metaCostToMicros(p.cost);
    if (micros === null) {
      badCosts += 1;
      continue;
    }
    const owner = ownerOf(p.phone, t, ours);
    const account =
      typeof owner === 'string' ? accounts.get(owner) : owner === undefined ? single : undefined;
    if (!account) {
      // a number none of our joint accounts holds (or two held that day): never guessed
      if (typeof owner !== 'string')
        unattributed.set(dayOf(t), (unattributed.get(dayOf(t)) ?? 0) + p.volume);
      continue;
    }
    if (account.billFrom === null || t < account.billFrom) continue;
    const day = dayOf(t);
    const cells = account.meta.get(day) ?? new Map<BillingDailyCategory, MetaCell>();
    const cell = cells.get(category) ?? { volume: 0, micros: 0 };
    cell.volume += p.volume;
    cell.micros += micros;
    cells.set(category, cell);
    account.meta.set(day, cells);
  }
  if (badCosts) {
    await alert(wa, result, {
      key: `usage-bad-cost:${wabaId}:${dayOf(today)}`,
      ttlSeconds: DAY_SECONDS,
      title: "Meta's WhatsApp bill had unreadable costs",
      body: `WABA ${wabaId}: ${String(badCosts)} pricing points had a cost that isn't a number; they were skipped (not charged).`,
    });
  }
  for (const [day, volume] of unattributed) {
    await alert(wa, result, {
      key: `usage-unattributed:${wabaId}:${day}`,
      ttlSeconds: 7 * DAY_SECONDS,
      title: 'Meta billed a number no account can be charged for',
      body: `WABA ${wabaId}, ${day}: ${String(volume)} paid WhatsApp messages came from a number that several (or none of the) accounts on this WABA held that day — that day was not charged or corrected for any account.`,
    });
  }
  // a day with volume nobody can be charged for is left as it is (no charge, no refund)
  const skip = new Set(unattributed.keys());
  for (const account of accounts.values()) {
    if (account.billFrom === null) continue;
    await billAccount(
      account,
      {
        wabaId,
        now,
        today,
        netFrom: Math.max(start, account.billFrom),
        postFrom: Math.max(postStart, account.billFrom),
        skip,
        markupBps: input.markupBps,
      },
      result,
    );
  }
};

const billAccount = async (
  account: JointAccount,
  input: {
    wabaId: string;
    now: Date;
    today: number;
    /** First day netted (may be one day before `postFrom`). */
    netFrom: number;
    /** First day whose rows are settled. */
    postFrom: number;
    skip: Set<string>;
    markupBps: number;
  },
  result: JointUsageResult,
) => {
  if (input.postFrom >= input.today) return;
  const days: string[] = [];
  for (let t = input.netFrom; t < input.today; t += DAY) {
    if (!input.skip.has(dayOf(t))) days.push(dayOf(t));
  }
  const posted = new Set(days.filter((d) => Date.parse(`${d}T00:00:00Z`) >= input.postFrom));
  // our messages by SEND time (Meta accepted it: `sentAt`; older rows: `at`); held counts as
  // covered (charged at capture), late-charged ones count on their send day
  const sent = await MessageModel.aggregate<{
    _id: { day: string; category: string | null };
    volume: number;
  }>([
    {
      $match: {
        accountId: account.accountId,
        channelId: { $in: account.channelIds },
        direction: 'out',
        // created up to 3 days before it was sent (a queue, a schedule)
        at: { $gte: new Date(input.netFrom - 3 * DAY), $lt: new Date(input.today) },
        'billing.status': { $in: ['held', 'captured', 'late_charged'] },
        'billing.billable': { $ne: false },
        'billing.pricingType': { $not: /^free/i },
      },
    },
    {
      $project: {
        day: { $dateToString: { format: '%Y-%m-%d', date: { $ifNull: ['$sentAt', '$at'] } } },
        category: { $ifNull: ['$billing.metaCategory', '$billing.category'] },
      },
    },
    { $match: { day: { $in: days } } },
    { $group: { _id: { day: '$day', category: '$category' }, volume: { $sum: 1 } } },
  ]);
  const ourByDay = new Map<string, CategoryCount>();
  for (const o of sent) {
    const category = asCategory(o._id.category);
    if (!category) continue;
    const m = ourByDay.get(o._id.day) ?? new Map<BillingDailyCategory, number>();
    m.set(category, (m.get(category) ?? 0) + o.volume);
    ourByDay.set(o._id.day, m);
  }
  // net over the whole window: our surplus on one day cancels Meta's excess on its neighbour
  const metaWin: CategoryCount = new Map();
  const ourWin: CategoryCount = new Map();
  for (const day of days) {
    for (const [c, cell] of account.meta.get(day) ?? new Map<BillingDailyCategory, MetaCell>())
      metaWin.set(c, (metaWin.get(c) ?? 0) + cell.volume);
    for (const [c, v] of ourByDay.get(day) ?? new Map<BillingDailyCategory, number>())
      ourWin.set(c, (ourWin.get(c) ?? 0) + v);
  }
  const outsideWin = outsideVolumes(metaWin, ourWin);
  // … then put each category's outside volume on the days where Meta's count beat ours
  const outsideOn = new Map<string, number>();
  for (const [category, total] of outsideWin) {
    const weights = new Map(
      days.map((d) => [
        d,
        (account.meta.get(d)?.get(category)?.volume ?? 0) - (ourByDay.get(d)?.get(category) ?? 0),
      ]),
    );
    for (const [d, v] of spread(total, weights)) outsideOn.set(`${d}|${category}`, v);
  }
  const existing = await WhatsAppJointUsageModel.find({
    accountId: account.accountId,
    wabaId: input.wabaId,
    day: { $in: [...posted] },
  })
    .select({ day: 1, category: 1 })
    .lean<{ day: string; category: BillingDailyCategory }[]>();
  const override = await accountWhatsAppPricing(account.accountId);
  const markupBps = override?.markupBps ?? input.markupBps;
  const charged = { micros: 0, days: [] as string[], balance: 0 };
  for (const day of days) {
    if (!posted.has(day)) continue; // netting context only
    const cells = account.meta.get(day) ?? new Map<BillingDailyCategory, MetaCell>();
    const ourVol = ourByDay.get(day) ?? new Map<BillingDailyCategory, number>();
    const cats = new Set<BillingDailyCategory>([
      ...cells.keys(),
      ...ourVol.keys(),
      ...existing.filter((r) => r.day === day).map((r) => r.category),
    ]);
    for (const category of cats) {
      const cell = cells.get(category) ?? { volume: 0, micros: 0 };
      const outsideVolume = outsideOn.get(`${day}|${category}`) ?? 0;
      const price = outsidePrice({
        outsideVolume,
        metaVolume: cell.volume,
        metaCostMicros: cell.micros,
        markupBps,
        fixedPriceMicros: override?.fixedPrices?.[FIXED_KEY[category]] ?? null,
      });
      const res = await settleRow(
        {
          accountId: account.accountId,
          wabaId: input.wabaId,
          day,
          category,
          now: input.now,
          fields: {
            metaVolume: cell.volume,
            metaCostMicros: cell.micros,
            ourVolume: ourVol.get(category) ?? 0,
            outsideVolume,
            capturedMicros: Math.max(0, cell.micros - price.metaPartMicros),
            targetMicros: price.priceMicros,
          },
          metaPartMicros: price.metaPartMicros,
        },
        result,
      );
      result.rows += 1;
      if (res && res.amount > 0) {
        charged.micros += res.amount;
        charged.days.push(day);
        charged.balance = res.balance;
      }
    }
  }
  if (charged.micros > 0) {
    await outsideBell(account.accountId, charged.days, charged.micros, charged.balance);
  }
};

/**
 * Brings one usage row's ledger to its target: recovered = the ledger entries of the row
 * (by ref); delta > 0 → a charge, < 0 → a correction credit (never more than recovered).
 * The Meta-cost / markup split keeps the row's ledger at the target's split (a correction
 * gives back the Meta cost it charged, not the whole refund as Meta cost). The row is
 * written in the same transaction, conditional on the `seq` read here, with a key per
 * (row, seq) — a crash, a rerun or a second worker can't post twice.
 */
const settleRow = async (
  input: {
    accountId: Types.ObjectId;
    wabaId: string;
    day: string;
    category: BillingDailyCategory;
    now: Date;
    fields: {
      metaVolume: number;
      metaCostMicros: number;
      ourVolume: number;
      outsideVolume: number;
      capturedMicros: number;
      targetMicros: number;
    };
    metaPartMicros: number;
  },
  result: JointUsageResult,
): Promise<{ amount: number; balance: number } | null> => {
  const filter = {
    accountId: input.accountId,
    wabaId: input.wabaId,
    day: input.day,
    category: input.category,
  };
  const ref: LedgerRef = {
    type: 'usage',
    id: `${JOINT_USAGE_REF_PREFIX}${input.wabaId}:${input.day}:${input.category}`,
  };
  const row = await WhatsAppJointUsageModel.findOne(filter).lean();
  const ledger = await ledgerNetByRef(input.accountId, ref);
  const recovered = ledger.netMicros;
  const seq = row?.seq ?? 0;
  const target = input.fields.targetMicros;
  // target ≥ 0, so a correction never gives back more than the row recovered
  const delta = target - recovered;
  const fields = { ...input.fields, lastFetchedAt: input.now };
  if (delta === 0) {
    await WhatsAppJointUsageModel.updateOne(
      filter,
      { $set: { ...fields, recoveredMicros: recovered }, $setOnInsert: { seq: 0 } },
      { upsert: true },
    );
    return null;
  }
  const write = async (session: ClientSession) => {
    const next = { ...fields, recoveredMicros: recovered + delta };
    if (row) {
      const res = await WhatsAppJointUsageModel.updateOne(
        { _id: row._id, seq },
        { $set: next, $inc: { seq: 1 } },
        { session },
      );
      if (res.matchedCount !== 1) {
        throw new ConflictError('CONFLICT_INVALID_STATE', 'The usage row changed meanwhile.');
      }
    } else {
      await WhatsAppJointUsageModel.create([{ ...filter, ...next, seq: 1 }], { session });
    }
  };
  const amount = Math.abs(delta);
  const clamp = (v: number) => Math.min(amount, Math.max(0, v));
  const metaShare =
    delta > 0
      ? clamp(input.metaPartMicros - ledger.metaCostMicros)
      : clamp(ledger.metaCostMicros - input.metaPartMicros);
  const res = await postWhatsAppOutsideUsage({
    accountId: input.accountId,
    amountMicros: delta,
    idempotencyKey: `wa-joint-usage:${input.accountId.toString()}:${input.wabaId}:${input.day}:${input.category}:${String(seq + 1)}`,
    breakdown: {
      kind: 'whatsapp',
      waCategory: input.category,
      metaCostMicros: metaShare,
      markupMicros: amount - metaShare,
    },
    ref,
    note:
      delta > 0
        ? `WhatsApp messages sent outside NotifyNow (Meta bill, ${input.day})`
        : `WhatsApp Meta bill correction (${input.day})`,
    write,
  });
  if (res.replay) return null;
  if (delta > 0) {
    result.charged += 1;
    result.chargedMicros += delta;
  } else {
    result.refunded += 1;
    result.refundedMicros += amount;
  }
  return { amount: delta, balance: res.wallet.balanceMicros };
};

/** `GET /admin/whatsapp/joint-usage` — rows (newest day first) + totals; ≤ 92 days. */
export const jointUsageReport = async (
  input: { accountId?: string | undefined; from?: string | undefined; to?: string | undefined },
  now = new Date(),
) => {
  const to = input.to ?? dayOf(now);
  const from = input.from ?? dayOf(new Date(Date.parse(`${to}T00:00:00Z`) - 29 * DAY));
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY;
  if (span < 0)
    throw new ValidationError([{ path: 'from', message: 'from must be on or before to' }]);
  if (span + 1 > WHATSAPP_JOINT_LIMITS.usageReportMaxDays) {
    throw new ValidationError([
      {
        path: 'to',
        message: `At most ${String(WHATSAPP_JOINT_LIMITS.usageReportMaxDays)} days`,
      },
    ]);
  }
  const rows = await WhatsAppJointUsageModel.find({
    ...(input.accountId ? { accountId: new Types.ObjectId(input.accountId) } : {}),
    day: { $gte: from, $lte: to },
  })
    .sort({ day: -1, accountId: 1, wabaId: 1, category: 1 })
    .limit(5000)
    .lean();
  const names = new Map(
    (
      await AccountModel.find({
        _id: { $in: [...new Set(rows.map((r) => r.accountId.toString()))] },
      })
        .select({ name: 1 })
        .lean<{ _id: Types.ObjectId; name: string }[]>()
    ).map((a) => [a._id.toString(), a.name]),
  );
  const totals = { metaCostMicros: 0, capturedMicros: 0, recoveredMicros: 0 };
  for (const r of rows) {
    totals.metaCostMicros += r.metaCostMicros;
    totals.capturedMicros += r.capturedMicros;
    totals.recoveredMicros += r.recoveredMicros;
  }
  return {
    rows: rows.map((r) => ({
      accountId: r.accountId.toString(),
      accountName: names.get(r.accountId.toString()) ?? null,
      wabaId: r.wabaId,
      day: r.day,
      category: r.category,
      metaVolume: r.metaVolume,
      metaCostMicros: r.metaCostMicros,
      ourVolume: r.ourVolume ?? 0,
      outsideVolume: r.outsideVolume ?? 0,
      capturedMicros: r.capturedMicros,
      targetMicros: r.targetMicros ?? 0,
      recoveredMicros: r.recoveredMicros,
    })),
    totals,
  };
};
