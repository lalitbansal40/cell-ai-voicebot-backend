import { FAKE_CREDIT_LINE_ID, isMetaApiError, type MetaWaba } from '../../core/meta';
import { CREDIT_LINE_CURRENCIES } from '../../db/models/platform-settings.model';
import type { WaStatusReason, WhatsAppChannelDoc } from '../../db/models/whatsapp-channel.model';
import { getLogger } from '../../shared/logger';

import { jointConsoleOf, nowOf, type WhatsAppContext } from './context';
import { alertJointKeyInvalid, alertJointKeyMissing, alertJointSetupFailed } from './joint-alerts';
import { getJointSolutionSettings, jointConsoleKey } from './joint-solution-config';

/** Currencies Meta's credit sharing supports. */
export { CREDIT_LINE_CURRENCIES };

/** JS: the joint credit line was relayed — the share job attaches it in a few minutes. */
export const JOINT_PENDING_REASON: WaStatusReason = {
  code: 'credit_line_pending',
  message: 'The credit line is being set up. This takes about 5 minutes.',
  step: 'billing',
};
/**
 * JS: the joint credit line couldn't be relayed / shared. Owners never see Pinnacle's name
 * or words: those stay in `creditLine.error` (superadmin only).
 */
export const JOINT_FAILED_REASON: WaStatusReason = {
  code: 'credit_line_failed',
  message: "WhatsApp billing for this number couldn't be activated. Support has been told.",
  step: 'billing',
};
/** JS: no console key on this server (support is told). */
export const JOINT_NOT_CONFIGURED_REASON: WaStatusReason = {
  ...JOINT_FAILED_REASON,
  code: 'credit_line_not_configured',
};
/** JS: support paused the joint credit line of this number. */
export const JOINT_SUSPENDED_REASON: WaStatusReason = {
  code: 'credit_line_suspended',
  message: 'WhatsApp billing for this number is paused by support.',
  step: 'billing',
};

export interface BillingResult {
  patch: Pick<Partial<WhatsAppChannelDoc>, 'creditLine' | 'paymentMethodOk'>;
  fail?: WaStatusReason;
  /** The credit line was attached in this run (audit `whatsapp.credit_line_attached`). */
  attached: boolean;
}

const failed = (
  channel: WhatsAppChannelDoc,
  code: string,
  message: string,
  error: string,
): BillingResult => ({
  patch: { creditLine: { ...channel.creditLine, status: 'failed', error: error.slice(0, 300) } },
  fail: { code, message: message.slice(0, 300), step: 'billing' },
  attached: false,
});

/**
 * Who pays Meta (account setting, copied to the channel at connect):
 * - `platform`: our System User joins the WABA, then our credit line is attached
 *   (`whatsapp_credit_sharing_and_attach`); any problem → `action_needed`.
 * - `customer`: nothing to attach — `paymentMethodOk` follows the WABA's funding source.
 * Token errors (`tokenInvalid`) are rethrown (the caller marks the channel).
 */
export const setupBilling = async (
  ctx: WhatsAppContext,
  channel: WhatsAppChannelDoc,
  token: string,
  waba: MetaWaba,
): Promise<BillingResult> => {
  // PN (D11): a managed number is billed on the partner's credit line — never attach ours
  if (channel.provider === 'pinnacle') return { patch: {}, attached: false };
  // JS: Pinnacle's line can't be removed from the WABA — a joint row stays joint (and
  // platform-paid) whatever the account payer says; it never becomes `not_needed`
  if (channel.creditLine.via === 'pinnacle_joint') {
    const joint = await getJointSolutionSettings();
    return setupJointBilling(ctx, channel, waba, jointConsoleKey(ctx, joint));
  }
  if (channel.metaPayer === 'customer') {
    return {
      patch: {
        creditLine: {
          status: 'not_needed',
          allocationConfigId: null,
          error: null,
          at: null,
          via: channel.creditLine.via ?? null,
        },
        paymentMethodOk: Boolean(waba.primaryFundingId),
      },
      attached: false,
    };
  }
  if (channel.creditLine.status === 'attached') return { patch: {}, attached: false };
  // JS: only numbers connected after migration 0034 (`via` null) take Pinnacle's line;
  // older rows are stamped `platform_meta` and keep the BSP attach / admin confirm
  if (!channel.creditLine.via) {
    const joint = await getJointSolutionSettings();
    const key = jointConsoleKey(ctx, joint);
    if (joint.enabled && key) return setupJointBilling(ctx, channel, waba, key);
  }
  const fake = ctx.meta.provider === 'fake';
  const systemToken = fake ? 'fake-system-user-token' : ctx.env.META_SYSTEM_USER_TOKEN;
  if (!fake && (!ctx.env.META_CREDIT_LINE_ID || !systemToken)) {
    return failed(
      channel,
      'credit_line_not_configured',
      "Platform credit line isn't configured on this server.",
      'not_configured',
    );
  }
  const currency = waba.currency ?? '';
  if (!(CREDIT_LINE_CURRENCIES as readonly string[]).includes(currency)) {
    return failed(
      channel,
      'unsupported_currency',
      `Couldn't attach the platform credit line: the WhatsApp account currency (${currency || 'unknown'}) isn't supported — use ${CREDIT_LINE_CURRENCIES.join(', ')} or switch this account to "customer pays Meta".`,
      `unsupported currency ${currency}`,
    );
  }
  try {
    const ownerId = await ctx.meta.getTokenOwner(systemToken ?? '');
    await ctx.meta.assignSystemUser(token, channel.wabaId, ownerId);
    const { allocationConfigId } = await ctx.meta.attachCreditLine(channel.wabaId, currency);
    try {
      await ctx.meta.getAllocation(allocationConfigId);
    } catch (err) {
      // optional check — the attach already succeeded
      getLogger().warn(
        { channelId: channel._id.toString(), code: isMetaApiError(err) ? err.code : null },
        'whatsapp: credit line allocation check failed',
      );
    }
    return {
      patch: {
        creditLine: {
          status: 'attached',
          allocationConfigId,
          error: null,
          at: nowOf(ctx),
          via: 'platform_meta',
        },
        paymentMethodOk: null,
      },
      attached: true,
    };
  } catch (err) {
    if (!isMetaApiError(err) || err.tokenInvalid) throw err;
    return failed(
      channel,
      'credit_line_failed',
      `Couldn't attach the platform credit line: ${err.message}`,
      err.message,
    );
  }
};

const jointFailed = (
  channel: WhatsAppChannelDoc,
  reason: WaStatusReason,
  error: string,
): BillingResult => ({
  patch: {
    creditLine: {
      ...channel.creditLine,
      via: 'pinnacle_joint',
      status: 'failed',
      error: error.slice(0, 300),
    },
    paymentMethodOk: null,
  },
  fail: reason,
  attached: false,
});

/**
 * JS (plan "Billing step"): Pinnacle's console, step 2 (relay) on the first run; the share
 * (step 3) waits for the job (`whatsapp.joint_share`, ≥ `shareDelayMinutes` later), so the
 * number stays `action_needed` with `credit_line_pending` until then. A console refusal
 * never marks the number for reconnect (its token is fine — the console key isn't). Retry
 * setup / the health pass never restart a failed share (only superadmin Share now does).
 */
const setupJointBilling = async (
  ctx: WhatsAppContext,
  channel: WhatsAppChannelDoc,
  waba: MetaWaba,
  key: string | null,
): Promise<BillingResult> => {
  const line = channel.creditLine;
  if (line.status === 'attached') return { patch: {}, attached: false };
  if (line.status === 'suspended')
    return { patch: {}, fail: JOINT_SUSPENDED_REASON, attached: false };
  if (line.relayedAt) {
    // the share failed every attempt: support was told; Share now starts again
    if (line.status === 'failed') return { patch: {}, fail: JOINT_FAILED_REASON, attached: false };
    if (line.status === 'pending_share') {
      return { patch: {}, fail: JOINT_PENDING_REASON, attached: false };
    }
    return {
      patch: {
        creditLine: { ...line, via: 'pinnacle_joint', status: 'pending_share', error: null },
        paymentMethodOk: null,
      },
      fail: JOINT_PENDING_REASON,
      attached: false,
    };
  }
  const label = channel.displayPhoneNumber ?? channel.label;
  if (!key) {
    await alertJointKeyMissing(ctx);
    return jointFailed(channel, JOINT_NOT_CONFIGURED_REASON, 'not_configured');
  }
  const businessId = waba.businessId ?? channel.businessId;
  if (!businessId || !channel.phoneNumberId) {
    await alertJointSetupFailed(ctx, channel._id.toString(), label, 'business id missing');
    return jointFailed(channel, JOINT_FAILED_REASON, 'business id missing');
  }
  try {
    await jointConsoleOf(ctx).relayEmbeddedDetails(key, {
      wabaId: channel.wabaId,
      phoneNumberId: channel.phoneNumberId,
      businessId,
    });
  } catch (err) {
    if (!isMetaApiError(err)) throw err;
    if (err.tokenInvalid) await alertJointKeyInvalid(ctx);
    else await alertJointSetupFailed(ctx, channel._id.toString(), label, err.message);
    return jointFailed(channel, JOINT_FAILED_REASON, err.message);
  }
  return {
    patch: {
      creditLine: {
        ...line,
        via: 'pinnacle_joint',
        status: 'pending_share',
        relayedAt: nowOf(ctx),
        error: null,
        attempts: 0,
      },
      paymentMethodOk: null,
    },
    fail: JOINT_PENDING_REASON,
    attached: false,
  };
};

/** The credit line id shown to superadmins (fake provider: `fake_ecl_1`). */
export const creditLineIdOf = (ctx: WhatsAppContext): string | null =>
  ctx.meta.provider === 'fake' ? FAKE_CREDIT_LINE_ID : (ctx.env.META_CREDIT_LINE_ID ?? null);
