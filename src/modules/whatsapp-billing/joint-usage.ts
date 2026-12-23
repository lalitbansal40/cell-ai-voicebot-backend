import { Types } from 'mongoose';

import { WHATSAPP_JOINT_LIMITS } from '../../config/limits';
import { chargeWhatsAppOutsideUsage } from '../../core/billing/engine';
import { ceilToPaise, rateToMicros } from '../../core/billing/whatsapp';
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
import { ValidationError } from '../../shared/errors/app-error';
import { getLogger } from '../../shared/logger';
import { BPS_SCALE, ceilDiv, formatInr } from '../../shared/money';
import { notify } from '../notifications/notifications.service';
import { TEMPLATE_NOTIFICATIONS } from '../templates/notification-types';
import { openSecret, type WhatsAppContext } from '../whatsapp/context';
import { getJointSolutionSettings } from '../whatsapp/joint-solution-config';

import { accountWhatsAppPricing, whatsAppBillingSettings } from './pricing.service';

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** When the usage job last fetched Meta's bill (the hourly schedule skips until it's due). */
export const JOINT_USAGE_LAST_RUN_KEY = 'wa:joint-usage:last-run';

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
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

interface Totals {
  volume: number;
  micros: number;
}

export interface JointUsageResult {
  skipped?: 'not_due';
  wabas: number;
  rows: number;
  charged: number;
  chargedMicros: number;
  failed: number;
}

/**
 * The selling price of Meta cost our messages didn't cover: the account's fixed price × the
 * uncovered volume, else the cost × (1 + markup). Nothing uncovered → 0 (free messages too).
 */
export const uncoveredPrice = (input: {
  uncoveredMicros: number;
  uncoveredVolume: number;
  markupBps: number;
  fixedPriceMicros: number | null | undefined;
}): number => {
  if (input.uncoveredMicros <= 0) return 0;
  if (input.fixedPriceMicros !== undefined && input.fixedPriceMicros !== null) {
    return ceilToPaise(Math.max(0, input.fixedPriceMicros) * Math.max(0, input.uncoveredVolume));
  }
  return ceilToPaise(
    ceilDiv(input.uncoveredMicros * (BPS_SCALE + Math.max(0, input.markupBps)), BPS_SCALE),
  );
};

const negativeBalanceBell = async (accountId: Types.ObjectId, amountMicros: number) => {
  const spec = TEMPLATE_NOTIFICATIONS['wallet.whatsapp_late_charge'];
  await notify({
    accountId,
    permission: 'wallet.topup',
    type: 'wallet.whatsapp_late_charge',
    title: 'WhatsApp messages sent outside NotifyNow charged',
    body: `Meta billed WhatsApp messages sent outside NotifyNow (${formatInr(amountMicros)}). Your balance is below zero — add money to keep sending.`,
    link: spec.link(),
  });
};

/**
 * JS `billing.whatsapp_joint_usage` (plan "Bill fetch → wallet"): for every account × WABA
 * with a Joint Solution credit line that was ever shared, Meta's `pricing_analytics` from
 * today − 2 (UTC) to now, minus the Meta cost our captured messages already covered, at the
 * account's price → the wallet (only the increase since the last run; never a refund).
 * Runs hourly; does work every `usageEveryHours` (or always with `force`).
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
    failed: 0,
  };
  const settings = await getJointSolutionSettings();
  if (!options.force) {
    const last = Number(await wa.redis.get(JOINT_USAGE_LAST_RUN_KEY).catch(() => null));
    // 5 minutes of slack: an hourly schedule meets "every 6 hours" on the hour
    if (last && now.getTime() - last < settings.usageEveryHours * HOUR - 5 * 60_000) {
      return { ...result, skipped: 'not_due' };
    }
  }
  await wa.redis.set(JOINT_USAGE_LAST_RUN_KEY, String(now.getTime())).catch(() => null);

  const start = new Date(
    Math.floor(now.getTime() / DAY) * DAY - WHATSAPP_JOINT_LIMITS.usageLookbackDays * DAY,
  );
  // PN: managed numbers are billed by the partner; non-JS numbers by the nightly reconcile
  const joint = await WhatsAppChannelModel.find({
    'creditLine.via': 'pinnacle_joint',
    'creditLine.sharedAt': { $ne: null },
    provider: { $ne: 'pinnacle' },
  })
    .select('+tokenSealed')
    .sort({ updatedAt: -1 })
    .lean<WhatsAppChannelDoc[]>();
  const wabas = new Map<string, WhatsAppChannelDoc>();
  for (const c of joint) {
    const k = `${c.accountId.toString()}|${c.wabaId}`;
    // the newest row with a token reads the WABA's bill
    if (!wabas.has(k) || (!wabas.get(k)?.tokenSealed && c.tokenSealed)) wabas.set(k, c);
  }
  result.wabas = wabas.size;
  const platform = await whatsAppBillingSettings();

  for (const channel of wabas.values()) {
    try {
      if (!channel.tokenSealed) throw new Error('no token');
      const points = await wa.meta.getPricingAnalytics(
        openSecret(wa, channel.tokenSealed),
        channel.wabaId,
        { start, end: now },
      );
      const meta = new Map<string, Totals>();
      for (const p of points) {
        const category = asCategory(p.category);
        if (!category) continue;
        const k = `${dayOf(p.start)}|${category}`;
        const t = meta.get(k) ?? { volume: 0, micros: 0 };
        t.volume += p.volume;
        t.micros += rateToMicros(String(p.cost)) ?? 0;
        meta.set(k, t);
      }
      // every number of the account on this WABA (same query as the nightly reconcile)
      const channelIds = (
        await WhatsAppChannelModel.find({ accountId: channel.accountId, wabaId: channel.wabaId })
          .select({ _id: 1 })
          .lean<{ _id: Types.ObjectId }[]>()
      ).map((c) => c._id);
      const ours = await MessageModel.aggregate<{
        _id: { day: string; category: string };
        volume: number;
        micros: number;
      }>([
        {
          $match: {
            accountId: channel.accountId,
            channelId: { $in: channelIds },
            'billing.status': { $in: ['captured', 'late_charged'] },
            'billing.at': { $gte: start, $lt: now },
          },
        },
        {
          $group: {
            _id: {
              day: { $dateToString: { format: '%Y-%m-%d', date: '$billing.at' } },
              category: { $ifNull: ['$billing.metaCategory', '$billing.category'] },
            },
            volume: { $sum: 1 },
            micros: { $sum: '$billing.metaCostMicros' },
          },
        },
      ]);
      const captured = new Map<string, Totals>();
      for (const o of ours) {
        const category = asCategory(o._id.category);
        if (!category) continue;
        const k = `${o._id.day}|${category}`;
        const t = captured.get(k) ?? { volume: 0, micros: 0 };
        t.volume += o.volume;
        t.micros += o.micros;
        captured.set(k, t);
      }
      const override = await accountWhatsAppPricing(channel.accountId);
      const markupBps = override?.markupBps ?? platform.markupBps;
      for (const [k, m] of meta) {
        const [day = '', raw = 'service'] = k.split('|');
        const category = raw as BillingDailyCategory;
        const o = captured.get(k) ?? { volume: 0, micros: 0 };
        const uncoveredMicros = Math.max(0, m.micros - o.micros);
        const price = uncoveredPrice({
          uncoveredMicros,
          uncoveredVolume: Math.max(0, m.volume - o.volume),
          markupBps,
          fixedPriceMicros: override?.fixedPrices?.[FIXED_KEY[category]] ?? null,
        });
        const filter = { accountId: channel.accountId, wabaId: channel.wabaId, day, category };
        const row = await WhatsAppJointUsageModel.findOne(filter).lean();
        const recovered = row?.recoveredMicros ?? 0;
        const delta = price - recovered;
        let newRecovered = recovered;
        if (delta > 0) {
          const before = row ? Math.max(0, row.metaCostMicros - row.capturedMicros) : 0;
          const metaPart = Math.min(delta, Math.max(0, uncoveredMicros - before));
          const res = await chargeWhatsAppOutsideUsage({
            accountId: channel.accountId,
            amountMicros: delta,
            idempotencyKey: `wa-joint-usage:${channel.accountId.toString()}:${channel.wabaId}:${day}:${category}:${String(price)}`,
            breakdown: {
              kind: 'whatsapp',
              waCategory: category,
              metaCostMicros: metaPart,
              markupMicros: delta - metaPart,
            },
            ref: { type: 'usage', id: `wa-joint:${channel.wabaId}:${day}:${category}` },
            note: `WhatsApp messages sent outside NotifyNow (Meta bill, ${day})`,
          });
          newRecovered = price;
          if (!res.replay) {
            result.charged += 1;
            result.chargedMicros += delta;
            if (res.wallet.balanceMicros < 0) await negativeBalanceBell(channel.accountId, delta);
          }
        } else if (delta < 0) {
          // Meta's bill went down or our charges caught up: never refunded, only logged
          getLogger().info(
            { accountId: channel.accountId.toString(), day, category, deltaMicros: delta },
            'whatsapp joint usage: lower than charged (not refunded)',
          );
        }
        await WhatsAppJointUsageModel.updateOne(
          filter,
          {
            $set: {
              metaVolume: m.volume,
              metaCostMicros: m.micros,
              capturedMicros: o.micros,
              recoveredMicros: newRecovered,
              chargedPriceMicros: price,
              lastFetchedAt: now,
            },
          },
          { upsert: true },
        );
        result.rows += 1;
      }
    } catch (err) {
      result.failed += 1;
      getLogger().warn(
        {
          channelId: channel._id.toString(),
          code: isMetaApiError(err) ? err.code : null,
          errName: (err as Error).name,
        },
        'whatsapp joint usage: failed for a WABA',
      );
    }
  }
  getLogger().info({ ...result }, 'whatsapp joint usage: done');
  return result;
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
      capturedMicros: r.capturedMicros,
      recoveredMicros: r.recoveredMicros,
    })),
    totals,
  };
};
