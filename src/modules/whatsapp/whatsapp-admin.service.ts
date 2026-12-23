import type { Request } from 'express';
import { Types } from 'mongoose';

import type { Env } from '../../config/env';
import type { MetaBusinessProfileUpdate } from '../../core/meta';
import {
  AccountModel,
  DEFAULT_ACCOUNT_WHATSAPP,
  type AccountDoc,
  type AccountWhatsAppBilling,
} from '../../db/models/account.model';
import {
  MetaWebhookEventModel,
  type MetaEventStatus,
} from '../../db/models/meta-webhook-event.model';
import type { CreditLineCurrency } from '../../db/models/platform-settings.model';
import {
  WhatsAppChannelModel,
  type MetaPayer,
  type WhatsAppChannelDoc,
} from '../../db/models/whatsapp-channel.model';
import { requireAuth } from '../../shared/auth/auth-context';
import { AppError, ConflictError, NotFoundError } from '../../shared/errors/app-error';
import { recordAudit } from '../audit/audit.service';

import { channelListItem } from './channel-json';
import { auditChannel, type WaActor } from './channel-status';
import { sealSecret, type WhatsAppContext } from './context';
import { getWhatsAppSolutionId, setWhatsAppSolutionId } from './embedded-signup-config';
import type { WhatsAppJobs } from './jobs';
import { clearJointKeyAlert } from './joint-alerts';
import {
  getJointSolutionSettings,
  jointSolutionView,
  saveJointSolutionSettings,
} from './joint-solution-config';
import type { MetaCallingInput } from './meta-calling.service';
import type { PartnerActor } from './partner-api.service';
import { getBusinessProfile, updateBusinessProfile } from './profile.service';
import type { WhatsAppService } from './whatsapp.service';

export interface WhatsAppAdminDeps {
  ctx: WhatsAppContext;
  jobs: WhatsAppJobs;
  service: WhatsAppService;
}

const DAY = 86_400_000;

/** The superadmin acting (platform account), for audits and channel actions. */
export const platformActor = (req: Request): WaActor => {
  const auth = requireAuth(req);
  return {
    type: 'user',
    id: new Types.ObjectId(auth.userId ?? undefined),
    platform: true,
    ip: req.ip ?? null,
  };
};

const customerAccount = async (id: string): Promise<AccountDoc> => {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError();
  const account = await AccountModel.findById(id).lean<AccountDoc>();
  if (!account) throw new NotFoundError();
  if (account.isPlatform) {
    throw new ConflictError(
      'CONFLICT_INVALID_STATE',
      'The platform account cannot be managed here.',
    );
  }
  return account;
};

/** Booleans only for secrets — never values. */
export const whatsappStatus = async (env: Env) => {
  const since = new Date(Date.now() - DAY);
  const [byStatus, events, last, solutionId] = await Promise.all([
    WhatsAppChannelModel.aggregate<{ _id: string; n: number }>([
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
    MetaWebhookEventModel.aggregate<{ _id: string; n: number }>([
      { $match: { receivedAt: { $gte: since } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
    MetaWebhookEventModel.findOne({}, { receivedAt: 1 })
      .sort({ receivedAt: -1 })
      .lean<{ receivedAt: Date }>(),
    getWhatsAppSolutionId(),
  ]);
  const fake = env.META_PROVIDER === 'fake';
  return {
    enabled: env.WHATSAPP_ENABLED,
    provider: env.META_PROVIDER,
    graphVersion: env.META_GRAPH_VERSION,
    configured: {
      appId: Boolean(env.META_APP_ID),
      appSecret: fake ? Boolean(env.FAKE_META_APP_SECRET) : Boolean(env.META_APP_SECRET),
      configId: Boolean(env.META_ES_CONFIG_ID),
      solutionIdConfigured: Boolean(solutionId),
      verifyToken: Boolean(env.META_WEBHOOK_VERIFY_TOKEN),
      creditLine: fake || Boolean(env.META_CREDIT_LINE_ID),
      systemUserToken: fake || Boolean(env.META_SYSTEM_USER_TOKEN),
    },
    webhookUrl: `${env.APP_URL.replace(/\/+$/, '')}/api/v1/webhooks/meta`,
    deauthorizeUrl: `${env.APP_URL.replace(/\/+$/, '')}/api/v1/meta/deauthorize`,
    dataDeletionUrl: `${env.APP_URL.replace(/\/+$/, '')}/api/v1/meta/data-deletion`,
    lastEventAt: last ? last.receivedAt.toISOString() : null,
    // PN: managed numbers over the Pinnacle partner API (URLs are not secret)
    pinnacle: {
      enabled: env.PINNACLE_ENABLED,
      baseUrl: env.PINNACLE_BASE_URL,
      voiceBaseUrl: env.PINNACLE_VOICE_BASE_URL,
    },
    channelsByStatus: Object.fromEntries(byStatus.map((r) => [r._id, r.n])),
    eventsByStatus24h: Object.fromEntries(events.map((r) => [r._id, r.n])),
  };
};

/** Stores the public Partner Solution id in platform settings; never returns the value. */
export const updateWhatsAppSolutionId = async (req: Request, solutionId: string | null) => {
  const auth = requireAuth(req);
  await setWhatsAppSolutionId(solutionId, auth.userId ?? null);
  await recordAudit({
    accountId: auth.accountId,
    actor: { type: 'user', id: auth.userId ?? null, platform: true },
    action: 'whatsapp.embedded_signup_solution_updated',
    target: { type: 'platform_settings', id: 'whatsappEmbeddedSignup' },
    meta: { fields: ['embeddedSignup.solutionId'], configured: Boolean(solutionId) },
    ip: req.ip ?? null,
  });
  return { solutionIdConfigured: Boolean(solutionId) };
};

/** Webhook events — metadata only (never payloads). */
export const listEvents = async (query: { status?: MetaEventStatus; limit?: number }) => {
  const rows = await MetaWebhookEventModel.find(query.status ? { status: query.status } : {})
    .sort({ receivedAt: -1, _id: -1 })
    .limit(query.limit ?? 50)
    .lean<
      {
        _id: Types.ObjectId;
        field: string;
        status: MetaEventStatus;
        attempts: number;
        error: string | null;
        wabaId: string | null;
        phoneNumberId: string | null;
        accountId: Types.ObjectId | null;
        channelId: Types.ObjectId | null;
        receivedAt: Date;
        processedAt: Date | null;
      }[]
    >();
  return rows.map((r) => ({
    id: r._id.toString(),
    field: r.field,
    status: r.status,
    attempts: r.attempts,
    error: r.error,
    wabaId: r.wabaId,
    phoneNumberId: r.phoneNumberId,
    accountId: r.accountId?.toString() ?? null,
    channelId: r.channelId?.toString() ?? null,
    receivedAt: r.receivedAt.toISOString(),
    processedAt: r.processedAt ? r.processedAt.toISOString() : null,
  }));
};

/** Failed (or ignored) events go back to `received` and into the queue. */
export const replayEvent = async (req: Request, deps: WhatsAppAdminDeps, id: string) => {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Event not found');
  const event = await MetaWebhookEventModel.findOneAndUpdate(
    { _id: id, status: { $in: ['failed', 'ignored'] } },
    { $set: { status: 'received', error: null, attempts: 0, processedAt: null } },
    { returnDocument: 'after' },
  ).lean<{ _id: Types.ObjectId; field: string }>();
  if (!event) {
    if (await MetaWebhookEventModel.exists({ _id: id })) {
      throw new ConflictError(
        'CONFLICT_INVALID_STATE',
        'Only failed or ignored events can be replayed.',
      );
    }
    throw new NotFoundError('Event not found');
  }
  await deps.jobs.enqueueEvent(event._id.toString());
  const auth = requireAuth(req);
  await recordAudit({
    accountId: auth.accountId,
    actor: { type: 'user', id: auth.userId ?? null, platform: true },
    action: 'whatsapp.event_replayed',
    target: { type: 'meta_webhook_event', id: event._id.toString() },
    meta: { field: event.field },
    ip: req.ip ?? null,
  });
  return { id: event._id.toString(), status: 'received' as const };
};

/** One number on the superadmin account detail (no secrets; JS: joint credit line fields). */
export const adminChannelRow = (c: WhatsAppChannelDoc) => ({
  id: c._id.toString(),
  label: c.label,
  status: c.status,
  mode: c.mode,
  displayPhoneNumber: c.displayPhoneNumber,
  verifiedName: c.verifiedName,
  qualityRating: c.qualityRating,
  messagingLimitTier: c.messagingLimitTier,
  metaPayer: c.metaPayer,
  creditLineStatus: c.creditLine.status,
  creditLineAdminConfirmedAt: c.creditLine.adminConfirmedAt?.toISOString() ?? null,
  statusReasonStep: c.statusReason?.step ?? null,
  connectedAt: c.connectedAt ? c.connectedAt.toISOString() : null,
  // PN: managed numbers — partner details for the superadmin (never the key or secret)
  provider: c.provider,
  managed: c.provider === 'pinnacle',
  pinnacle:
    c.provider === 'pinnacle' && c.pinnacle
      ? {
          keyLast4: c.pinnacle.keyLast4,
          webhookUrl: c.pinnacle.webhookUrl,
          webhookSetAt: c.pinnacle.webhookSetAt ? c.pinnacle.webhookSetAt.toISOString() : null,
          keyCheckedAt: c.pinnacle.keyCheckedAt ? c.pinnacle.keyCheckedAt.toISOString() : null,
          lastBalanceErrorAt: c.pinnacle.lastBalanceErrorAt
            ? c.pinnacle.lastBalanceErrorAt.toISOString()
            : null,
        }
      : null,
  statusReasonCode: c.statusReason?.code ?? null,
  // SAC-T4: Meta numbers only (a managed number's webhook is the partner's)
  webhookStatus: c.provider === 'pinnacle' ? null : (c.webhookCheck?.status ?? 'unknown'),
  // JS: Pinnacle Joint Solution credit line (null on numbers from before)
  creditLineVia: c.creditLine.via ?? null,
  creditLineRelayedAt: c.creditLine.relayedAt?.toISOString() ?? null,
  creditLineSharedAt: c.creditLine.sharedAt?.toISOString() ?? null,
  creditLineSuspendedAt: c.creditLine.suspendedAt?.toISOString() ?? null,
  creditLineSuspendReason: c.creditLine.suspendReason ?? null,
  creditLineError: c.creditLine.error ?? null,
});
export type AdminChannelRow = ReturnType<typeof adminChannelRow>;

/** Summary rows for the superadmin account detail (no secrets). */
export const accountWhatsApp = async (accountId: Types.ObjectId) => {
  const [account, channels] = await Promise.all([
    AccountModel.findById(accountId).select({ whatsapp: 1, whatsappBilling: 1 }).lean<{
      whatsapp?: { metaPayer?: MetaPayer };
      whatsappBilling?: AccountWhatsAppBilling | null;
    }>(),
    // a deleted number is gone for everyone (its record stays for history)
    WhatsAppChannelModel.find({ accountId, deletedAt: null })
      .sort({ createdAt: -1 })
      .lean<WhatsAppChannelDoc[]>(),
  ]);
  return {
    whatsappBilling: {
      metaPayer: account?.whatsapp?.metaPayer ?? DEFAULT_ACCOUNT_WHATSAPP.metaPayer,
      // Phase 11: the account's WhatsApp price override (null = the global settings)
      markupBps: account?.whatsappBilling?.markupBps ?? null,
      fixedPrices: account?.whatsappBilling?.fixedPrices ?? null,
      platformFeeMicros: account?.whatsappBilling?.platformFeeMicros ?? null,
    },
    whatsappChannels: channels.map(adminChannelRow),
  };
};

/** Force disconnect with a reason (notification + email to owners / admins, audit both sides). */
export const adminDisconnect = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  reason: string,
) => {
  if (!Types.ObjectId.isValid(channelId)) throw new NotFoundError('WhatsApp number not found');
  const channel = await WhatsAppChannelModel.findById(channelId).lean<WhatsAppChannelDoc>();
  if (!channel) throw new NotFoundError('WhatsApp number not found');
  const actor = platformActor(req);
  const view = await deps.service.disconnect(channel.accountId, channelId, actor, {
    byAdminReason: reason,
  });
  await auditChannel(
    { ...channel, status: 'disconnected' },
    'whatsapp.channel_disconnected',
    actor,
    { byAdmin: true, reason, accountId: channel.accountId.toString() },
    new Types.ObjectId(requireAuth(req).accountId),
  );
  return view;
};

/* ── Superadmin: edit / delete any number ──────────────────────────────── */

const liveChannel = async (channelId: string): Promise<WhatsAppChannelDoc> => {
  if (!Types.ObjectId.isValid(channelId)) throw new NotFoundError('WhatsApp number not found');
  const channel = await WhatsAppChannelModel.findOne({
    _id: new Types.ObjectId(channelId),
    deletedAt: null,
  }).lean<WhatsAppChannelDoc>();
  if (!channel) throw new NotFoundError('WhatsApp number not found');
  return channel;
};

/** Superadmin renames a number of any account (the name in this app; Meta is not called). */
export const adminRenameChannel = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  label: string,
) => {
  const channel = await liveChannel(channelId);
  return deps.service.rename(channel.accountId, channelId, label, platformActor(req));
};

/** Superadmin reads a number's WhatsApp business profile (connected / restricted only). */
export const adminGetBusinessProfile = async (deps: WhatsAppAdminDeps, channelId: string) => {
  const channel = await liveChannel(channelId);
  return getBusinessProfile(deps.ctx, channel.accountId, channelId);
};

/** Superadmin edits a number's WhatsApp business profile at Meta (or through the partner). */
export const adminUpdateBusinessProfile = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  fields: MetaBusinessProfileUpdate,
) => {
  const channel = await liveChannel(channelId);
  return updateBusinessProfile(deps.ctx, channel.accountId, channelId, fields, platformActor(req));
};

/**
 * Superadmin deletes a number of any account, connected or not: an active number is
 * disconnected first (same as Disconnect: never deregistered at Meta, no owner email),
 * then it leaves every list. The record stays for history; audit on both accounts.
 */
export const adminDeleteChannel = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
) => {
  const channel = await liveChannel(channelId);
  const actor = platformActor(req);
  const disconnected = channel.status !== 'disconnected';
  if (disconnected) await deps.service.disconnect(channel.accountId, channelId, actor);
  const result = await deps.service.remove(channel.accountId, channelId, actor);
  await auditChannel(
    { ...channel, status: 'disconnected' },
    'whatsapp.channel_deleted',
    actor,
    { byAdmin: true, disconnected, accountId: channel.accountId.toString() },
    new Types.ObjectId(requireAuth(req).accountId),
  );
  return { ...result, disconnected };
};

/* ── PN: managed numbers over the Pinnacle partner API ─────────────────── */

/** Superadmin adds a number that lives at Pinnacle (key, details, our webhook at the partner). */
export const addManagedNumber = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  accountId: string,
  input: {
    label: string;
    wabaId: string;
    phoneNumberId: string;
    apiKey: string;
    creditLine: 'partner_pending' | 'partner_active';
  },
) => {
  const account = await customerAccount(accountId);
  if (account.status !== 'active') throw new AppError('AUTH_ACCOUNT_SUSPENDED');
  return deps.service.connectManaged({
    accountId: account._id,
    actor: platformActor(req),
    ...input,
  });
};

export const replaceManagedKey = (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  apiKey: string,
) => deps.service.replaceManagedKey(channelId, apiKey, platformActor(req));

export const resetManagedWebhook = (req: Request, deps: WhatsAppAdminDeps, channelId: string) =>
  deps.service.resetManagedWebhook(channelId, platformActor(req));

/** SAC-T4: Webhook check / Fix of any account's Meta number (superadmin). */
export const fixChannelWebhook = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
) => {
  if (!Types.ObjectId.isValid(channelId)) throw new NotFoundError('WhatsApp number not found');
  const channel = await WhatsAppChannelModel.findById(channelId)
    .select({ accountId: 1 })
    .lean<{ accountId: Types.ObjectId }>();
  if (!channel) throw new NotFoundError('WhatsApp number not found');
  return deps.service.fixWebhook(channel.accountId, channelId, platformActor(req), {
    byAdmin: true,
  });
};

export const setManagedCreditLine = (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  status: 'partner_pending' | 'partner_active',
) => deps.service.setManagedCreditLine(channelId, status, platformActor(req));

/** Superadmin attestation for a platform-billed WABA checked in Meta Business Settings. */
export const confirmCreditLine = (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  confirmed: true,
) => deps.service.confirmCreditLine(channelId, confirmed, platformActor(req));

/** Manual connect (platform test number): a System User token instead of a signup code. */
export const manualConnect = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  accountId: string,
  input: { wabaId: string; phoneNumberId: string; accessToken: string },
) => {
  const account = await customerAccount(accountId);
  if (account.status !== 'active') throw new AppError('AUTH_ACCOUNT_SUSPENDED');
  return deps.service.connect({
    accountId: account._id,
    actor: platformActor(req),
    mode: 'cloud_api',
    accessToken: input.accessToken,
    manual: true,
    sessionInfo: { wabaId: input.wabaId, phoneNumberId: input.phoneNumberId },
  });
};

/** The account of a channel (admin routes take the channel id only). */
const accountOfChannel = async (channelId: string): Promise<Types.ObjectId> => {
  if (!Types.ObjectId.isValid(channelId)) throw new NotFoundError('WhatsApp number not found');
  const channel = await WhatsAppChannelModel.findById(channelId)
    .select({ accountId: 1 })
    .lean<{ accountId: Types.ObjectId }>();
  if (!channel) throw new NotFoundError('WhatsApp number not found');
  return channel.accountId;
};

/** PMC: turn calls over Meta Graph on for a managed number of any account (token allowed). */
export const enableChannelMetaCalling = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  body: MetaCallingInput,
) => {
  const r = await deps.service.enableMetaCalling(
    await accountOfChannel(channelId),
    channelId,
    body,
    platformActor(req),
    { allowToken: true, byAdmin: true },
  );
  return { channel: channelListItem(r.channel), steps: r.steps };
};

/** PMC: calls of a managed number back to the partner (any account). */
export const disableChannelMetaCalling = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  body: { turnOffAtWhatsApp?: boolean | undefined },
) => {
  const r = await deps.service.disableMetaCalling(
    await accountOfChannel(channelId),
    channelId,
    body,
    platformActor(req),
    { byAdmin: true },
  );
  return {
    channel: channelListItem(r.channel),
    turnedOffAtWhatsApp: r.turnedOffAtWhatsApp,
    unsubscribed: r.unsubscribed,
  };
};

/** PMC: Check / Fix of a managed number's Meta calling (any account). */
export const checkChannelMetaCalling = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
) => {
  const r = await deps.service.checkMetaCalling(
    await accountOfChannel(channelId),
    channelId,
    platformActor(req),
    { byAdmin: true },
  );
  return { channel: channelListItem(r.channel), steps: r.steps };
};

/** PIN: the acting superadmin (their own session on the Admin pages). */
export const partnerActorOf = (req: Request): PartnerActor => {
  const auth = requireAuth(req);
  const id = auth.userId ?? '';
  return {
    superadminId: id,
    audit: { type: 'user', id: Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null },
    ip: req.ip ?? null,
  };
};

/** PIN: Reveal / Try it from the Admin pages — the account comes from the channel. */
export const accountOfManagedChannel = (channelId: string) => accountOfChannel(channelId);

/* ── JS: Pinnacle Joint Solution credit line (superadmin) ───────────────── */

/** `GET /admin/whatsapp/joint-solution` — never the key (last 4 characters only). */
export const getJointSolution = (deps: WhatsAppAdminDeps) => jointSolutionView(deps.ctx);

/**
 * `PUT /admin/whatsapp/joint-solution`: partial update; `apiKey` is sealed (null clears it).
 * Turning it on needs a key. Audit names the fields — never the key.
 */
export const updateJointSolution = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  body: {
    enabled?: boolean | undefined;
    apiKey?: string | null | undefined;
    currency?: CreditLineCurrency | undefined;
    shareDelayMinutes?: number | undefined;
    usageEveryHours?: number | undefined;
  },
) => {
  const auth = requireAuth(req);
  const current = await getJointSolutionSettings();
  const next = {
    ...current,
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    ...(body.currency !== undefined ? { currency: body.currency } : {}),
    ...(body.shareDelayMinutes !== undefined ? { shareDelayMinutes: body.shareDelayMinutes } : {}),
    ...(body.usageEveryHours !== undefined ? { usageEveryHours: body.usageEveryHours } : {}),
    ...(body.apiKey !== undefined
      ? { consoleApiKeySealed: body.apiKey === null ? null : sealSecret(deps.ctx, body.apiKey) }
      : {}),
  };
  if (next.enabled && !next.consoleApiKeySealed) {
    throw new AppError(
      'JOINT_SOLUTION_NOT_CONFIGURED',
      'Add the Pinnacle console API key before turning the Joint Solution credit line on.',
    );
  }
  await saveJointSolutionSettings(next, auth.userId ?? null);
  if (body.apiKey !== undefined) await clearJointKeyAlert(deps.ctx);
  const fields = Object.keys(body).filter(
    (k) => (body as Record<string, unknown>)[k] !== undefined,
  );
  await recordAudit({
    accountId: auth.accountId,
    actor: { type: 'user', id: auth.userId ?? null, platform: true },
    action: 'whatsapp.joint_solution_updated',
    target: { type: 'platform_settings', id: 'whatsappJointSolution' },
    meta: {
      fields: fields.map((f) => (f === 'apiKey' ? 'consoleApiKey' : f)),
      enabled: next.enabled,
      keyChanged: typeof body.apiKey === 'string',
      keyCleared: body.apiKey === null,
    },
    ip: req.ip ?? null,
  });
  return jointSolutionView(deps.ctx, next);
};

export const shareJointCreditLine = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
) => adminChannelRow(await deps.service.jointShareNow(channelId, platformActor(req)));

export const disableJointCreditLine = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
  reason: string,
) => adminChannelRow(await deps.service.jointDisable(channelId, reason, platformActor(req)));

export const enableJointCreditLine = async (
  req: Request,
  deps: WhatsAppAdminDeps,
  channelId: string,
) => adminChannelRow(await deps.service.jointEnable(channelId, platformActor(req)));
