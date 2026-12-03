import { Types } from 'mongoose';
import { z } from 'zod';

import { getEmail } from '../../core/email';
import {
  callingBlockSchema,
  isCallingRestrictionType,
  isMetaApiError,
  toCallingSettings,
  type MetaCallingSettings,
  type MetaCallingSettingsUpdate,
} from '../../core/meta';
import { AccountModel } from '../../db/models/account.model';
import {
  callHoursProblems,
  defaultCalling,
  WhatsAppChannelModel,
  type CallHours,
  type WaCalling,
  type WaCallingRestriction,
  type WhatsAppChannelDoc,
} from '../../db/models/whatsapp-channel.model';
import {
  AppError,
  NotFoundError,
  ValidationError,
  type ErrorDetail,
} from '../../shared/errors/app-error';
import { getLogger } from '../../shared/logger';
import { notify, usersWithPermission } from '../notifications/notifications.service';
import {
  auditChannel,
  emitChannelUpdated,
  numberName,
  NUMBERS_LINK,
  SYSTEM_ACTOR,
  type WaActor,
} from '../whatsapp/channel-status';
import {
  callingClientFor,
  callingViaOf,
  nowOf,
  phoneLast4,
  type WhatsAppContext,
} from '../whatsapp/context';
import { noteMetaCallingBroken } from '../whatsapp/meta-calling-alerts';
import { pinnacleWebhookUrl } from '../whatsapp/pinnacle-webhooks.service';
import { resetManagedNumbersCache } from '../whatsapp/webhooks.service';

import { callingUnavailableReason } from './availability';
import type { CallingSettingsPatchInput } from './calling.schema';
import {
  isMetaTokenInvalid,
  isPartnerCallingUnsupported,
  isPartnerRefusal,
  withCallErrors,
} from './errors';
import { aiRouteProblems } from './incoming-default';
import { callingView, type CallingView } from './json';
import { CALLING_NOTIFICATIONS } from './notification-types';
import { blockingProblem, createCallingReadiness } from './readiness';

/**
 * WhatsApp calling settings of a number (PHASE_12_PROMPT T12.5): ours (routing, ring
 * list, request text) + Meta's (status, call icon, call hours, callback permission,
 * restrictions). Meta's fields are written to Meta first, then stored; reads merge
 * the last Meta sync. Never logs tokens or customer data.
 */
export interface CallingDeps {
  ctx: WhatsAppContext;
  /** Opened business token of a usable channel (`whatsapp.service.getChannelToken`). */
  token: (
    channelId: Types.ObjectId | string,
  ) => Promise<{ channel: WhatsAppChannelDoc; token: string }>;
}

/**
 * PMC (D5): the client + token for a calling API of a number (Meta Graph for a managed number
 * with Meta calling on; the number's own provider otherwise).
 */
export const callingApiOf = async (deps: CallingDeps, channelId: Types.ObjectId | string) => {
  const { channel, token } = await deps.token(channelId);
  return callingClientFor(deps.ctx, channel, token);
};

const callingOf = (channel: WhatsAppChannelDoc): WaCalling => channel.calling ?? defaultCalling();

const load = async (accountId: Types.ObjectId, channelId: string): Promise<WhatsAppChannelDoc> => {
  const channel = await WhatsAppChannelModel.findOne({
    _id: new Types.ObjectId(channelId),
    accountId,
  }).lean<WhatsAppChannelDoc>();
  if (!channel) throw new NotFoundError('WhatsApp number not found');
  return channel;
};

const save = async (channelId: Types.ObjectId, set: Record<string, unknown>) => {
  const updated = await WhatsAppChannelModel.findOneAndUpdate(
    { _id: channelId },
    { $set: set },
    { returnDocument: 'after', runValidators: true },
  ).lean<WhatsAppChannelDoc>();
  if (!updated) throw new NotFoundError('WhatsApp number not found');
  emitChannelUpdated(updated);
  return updated;
};

/** Today (`YYYY-MM-DD`) in a time zone — holidays must not lie in the past. */
const todayIn = (tz: string, now: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

/** Our status from Meta's (a number that can't call stays `unavailable`). */
const ourStatus = (meta: string | null, unavailable: boolean, fallback: WaCalling['status']) =>
  unavailable
    ? 'unavailable'
    : meta === 'ENABLED'
      ? 'enabled'
      : meta === 'DISABLED'
        ? 'disabled'
        : fallback;

/** Meta's restrictions replace the calling ones we had (Meta's GET is the truth). */
const mergeRestrictions = (meta: MetaCallingSettings): WaCallingRestriction[] =>
  meta.restrictions.map((r) => ({ type: r.type, reason: r.reason, expiresAt: r.expiresAt }));

const NOT_APPLIED = 'WhatsApp did not apply the last change';

/** Fields of the write that WhatsApp's read-back doesn't show (T18B.1); empty = applied. */
export const readBackMismatch = (
  sent: MetaCallingSettingsUpdate,
  now: Pick<WaCalling, 'status' | 'callIconVisibility' | 'callHours'>,
  unavailable: boolean,
): string[] => {
  const off: string[] = [];
  if (sent.status && !unavailable) {
    const want = sent.status === 'ENABLED' ? 'enabled' : 'disabled';
    if (now.status !== want) off.push('status');
  }
  if (sent.callIconVisibility && sent.callIconVisibility !== now.callIconVisibility) {
    off.push('callIconVisibility');
  }
  if (sent.callHours && (sent.callHours.status === 'ENABLED') !== now.callHours.enabled) {
    off.push('callHours');
  }
  return off;
};

/** `account_settings_update` as relayed by the partner (Meta's payload, unchanged). */
const settingsWebhookSchema = z.looseObject({
  phone_number_settings: z.looseObject({ calling: callingBlockSchema.nullish() }),
});

/** Digits of 8+ (phone numbers, ids) → `…last4`; ≤ 300 chars (WPC D4). */
const maskPartnerText = (text: string): string =>
  text.replace(/\d{8,}/g, (d) => `…${d.slice(-4)}`).slice(0, 300);

/** The partner's own words of a raw or mapped error (masked), or `null`. */
export const partnerMessageOf = (err: unknown): string | null => {
  const raw = err instanceof AppError && isMetaApiError(err.cause) ? err.cause : err;
  if (!isMetaApiError(raw)) return null;
  const text = (raw.detail ?? raw.message).trim();
  return text ? maskPartnerText(text) : null;
};

/**
 * WPC D3: the whole `calling` object for Pinnacle's `POST /{phone}/settings` — our stored
 * settings merged with the patch (the Voice Wrapper doc only shows full bodies).
 */
export const partnerBody = (
  calling: WaCalling,
  patch: CallingSettingsPatchInput,
): MetaCallingSettingsUpdate => {
  const status = patch.status ?? (calling.status === 'enabled' ? 'enabled' : 'disabled');
  const hours = patch.callHours ?? calling.callHours;
  const countries = patch.iconCountries ?? calling.iconCountries;
  return {
    status: status === 'enabled' ? 'ENABLED' : 'DISABLED',
    callIconVisibility: patch.callIconVisibility ?? calling.callIconVisibility,
    ...(countries.length ? { iconCountries: [...new Set(countries)] } : {}),
    // hours off with no time slot: nothing to send (Meta refuses an empty weekly list)
    ...(hours.enabled || hours.weekly.length
      ? {
          callHours: {
            status: hours.enabled ? 'ENABLED' : 'DISABLED',
            timezoneId: hours.timezone,
            weekly: hours.weekly,
            holidays: hours.holidays,
          },
        }
      : {}),
    callbackPermissionStatus:
      (patch.callbackPermission ?? calling.callbackPermission) ? 'ENABLED' : 'DISABLED',
  };
};

export const createCallingSettings = (deps: CallingDeps) => {
  const { ctx } = deps;
  const callApi = (channelId: Types.ObjectId | string) => callingApiOf(deps, channelId);
  const readinessCheck = createCallingReadiness({ ctx, token: deps.token });

  /** The readiness checklist of a number (T18B.2). */
  const readiness = async (accountId: Types.ObjectId, channelId: string) =>
    readinessCheck.read(await load(accountId, channelId));

  const getCalling = async (accountId: Types.ObjectId, channelId: string): Promise<CallingView> =>
    callingView(await load(accountId, channelId), nowOf(ctx));

  /**
   * Meta's settings → our row (status, icon, hours, callback, restrictions). `throwOnError`
   * for the manual sync; jobs / webhooks store `lastError` and carry on.
   */
  /** PN (D15): calling is unavailable on a managed number the partner can't call with. */
  const markPartnerUnsupported = (channel: WhatsAppChannelDoc, message?: string | null) =>
    save(channel._id, {
      'calling.status': 'unavailable',
      'calling.unavailableReason': 'provider_unsupported',
      'calling.syncedAt': nowOf(ctx),
      'calling.lastError': message
        ? maskPartnerText(`Pinnacle refused calling on this number: ${message}`)
        : "The WhatsApp partner doesn't support calling on this number",
    });

  /**
   * WPC D5 / D6: a managed number's calls run over Pinnacle, which can't report call
   * settings (no GET). Checks the key and the webhook, clears a stale "partner doesn't
   * support" left by the old read, keeps the status last written from here.
   */
  const syncPartnerCalling = async (channel: WhatsAppChannelDoc): Promise<WhatsAppChannelDoc> => {
    const now = nowOf(ctx);
    const calling = callingOf(channel);
    const reason = callingUnavailableReason(channel);
    const problems: string[] = [];
    const pinnacle = ctx.pinnacle;
    if (!pinnacle) {
      problems.push("Managed numbers aren't set up on this server");
    } else {
      let key: string | null = null;
      try {
        ({ token: key } = await deps.token(channel._id));
      } catch {
        problems.push('The Pinnacle API key of this number is not usable');
      }
      if (key) {
        try {
          await pinnacle.getUserDetails(key);
        } catch (err) {
          const raw = err instanceof AppError && isMetaApiError(err.cause) ? err.cause : err;
          problems.push(
            isMetaApiError(raw) && raw.tokenInvalid
              ? 'Pinnacle refused the API key'
              : `Pinnacle did not answer: ${partnerMessageOf(err) ?? 'no answer'}`,
          );
        }
        try {
          const hook = await pinnacle.getWebhook(key, channel.phoneNumberId ?? '');
          if (hook?.url !== pinnacleWebhookUrl(ctx.env, channel._id)) {
            problems.push('The Pinnacle webhook does not point to us — Reset webhook');
          }
        } catch (err) {
          problems.push(`Pinnacle webhook not readable: ${partnerMessageOf(err) ?? 'no answer'}`);
        }
      }
    }
    return save(channel._id, {
      'calling.status': reason
        ? 'unavailable'
        : calling.status === 'unavailable'
          ? 'disabled'
          : calling.status,
      'calling.unavailableReason': reason,
      'calling.syncedAt': now,
      'calling.settingsSource': 'partner_write',
      'calling.lastError': problems.length ? maskPartnerText(problems.join('; ')) : null,
    });
  };

  /**
   * PMC (D14): Meta refused the token of a managed number's calls → Meta calling `error`,
   * calling unavailable until someone checks / turns it on again.
   */
  const markMetaCallingBroken = async (channel: WhatsAppChannelDoc) => {
    const now = nowOf(ctx);
    const flipped = await WhatsAppChannelModel.updateOne(
      { _id: channel._id, 'metaCalling.status': 'on' },
      {
        $set: {
          'metaCalling.status': 'error',
          'metaCalling.checkedAt': now,
          'metaCalling.error': {
            code: 'token_invalid',
            step: 'token',
            message: 'Meta no longer accepts the access for calls on this number',
          },
        },
      },
    );
    resetManagedNumbersCache();
    const saved = await save(channel._id, {
      'calling.status': 'unavailable',
      'calling.unavailableReason': 'meta_calling_broken',
      'calling.syncedAt': now,
      'calling.lastError': 'The Meta access for calls on this number stopped working',
    });
    // one bell per on → error change
    if (flipped.modifiedCount) await noteMetaCallingBroken(ctx, saved);
    return saved;
  };

  const syncCalling = async (
    channel: WhatsAppChannelDoc,
    options: { throwOnError?: boolean } = {},
  ): Promise<WhatsAppChannelDoc> => {
    // WPC D2: Pinnacle has no GET settings — never read them, never mark "unsupported" here
    if (callingViaOf(channel) === 'pinnacle') return syncPartnerCalling(channel);
    const now = nowOf(ctx);
    const calling = callingOf(channel);
    const unavailableReason = callingUnavailableReason(channel);
    let meta: MetaCallingSettings;
    try {
      const { token, api } = await callApi(channel._id);
      meta = await withCallErrors(() => api.getPhoneSettings(token, channel.phoneNumberId ?? ''));
    } catch (err) {
      const via = callingViaOf(channel);
      // PN (D15): the partner can't do calling for this managed number
      if (via === 'pinnacle' && isPartnerCallingUnsupported(err)) {
        const saved = await markPartnerUnsupported(channel);
        if (options.throwOnError) throw new AppError('WA_PROVIDER_UNSUPPORTED');
        return saved;
      }
      // PMC (D14): Meta calling of a managed number is broken (or its token just failed)
      const broken = err instanceof AppError && err.code === 'WA_META_CALLING_BROKEN';
      if (broken || (via === 'meta_direct' && isMetaTokenInvalid(err))) {
        const saved = broken
          ? await save(channel._id, {
              'calling.status': 'unavailable',
              'calling.unavailableReason': 'meta_calling_broken',
              'calling.syncedAt': now,
              'calling.lastError': 'The Meta access for calls on this number stopped working',
            })
          : await markMetaCallingBroken(channel);
        if (options.throwOnError) throw new AppError('WA_META_CALLING_BROKEN');
        return saved;
      }
      getLogger().warn(
        { channelId: channel._id.toString(), errName: (err as Error).name },
        'whatsapp calling: settings sync failed',
      );
      await WhatsAppChannelModel.updateOne(
        { _id: channel._id },
        { $set: { 'calling.lastError': 'Could not read the call settings from WhatsApp' } },
      );
      if (options.throwOnError) throw err;
      return channel;
    }
    const hours: CallHours = meta.callHours
      ? {
          enabled: meta.callHours.status === 'ENABLED',
          timezone: meta.callHours.timezoneId,
          weekly: meta.callHours.weekly,
          holidays: meta.callHours.holidays,
        }
      : calling.callHours;
    return save(channel._id, {
      'calling.status': ourStatus(meta.status, unavailableReason !== null, calling.status),
      'calling.unavailableReason': unavailableReason,
      'calling.callIconVisibility':
        meta.callIconVisibility === 'DISABLE_ALL' ? 'DISABLE_ALL' : 'DEFAULT',
      'calling.iconCountries': meta.iconCountries,
      'calling.callHours': callHoursProblems(hours).length ? calling.callHours : hours,
      'calling.callbackPermission': meta.callbackPermissionStatus === 'ENABLED',
      'calling.restrictions': mergeRestrictions(meta),
      'calling.syncedAt': now,
      'calling.settingsSource': 'meta_read',
      'calling.lastError': null,
    });
  };

  const validate = async (
    channel: WhatsAppChannelDoc,
    patch: CallingSettingsPatchInput,
    now: Date,
  ): Promise<void> => {
    const problems: ErrorDetail[] = [];
    const calling = callingOf(channel);
    if (patch.callHours) {
      const h = patch.callHours;
      for (const message of callHoursProblems(h)) problems.push({ path: 'callHours', message });
      if (h.enabled && h.weekly.length === 0) {
        problems.push({ path: 'callHours.weekly', message: 'Add at least one time range' });
      }
      const today = todayIn(h.timezone, now);
      h.holidays.forEach((d, i) => {
        if (d.date < today) {
          problems.push({
            path: `callHours.holidays.${String(i)}.date`,
            message: 'Must be today or later',
          });
        }
      });
    }
    const route = patch.inbound?.route ?? calling.inbound.route;
    const program =
      patch.inbound?.aiProgram !== undefined ? patch.inbound.aiProgram : calling.inbound.aiProgram;
    const routeChanges =
      patch.inbound?.route !== undefined || patch.inbound?.aiProgram !== undefined;
    if (routeChanges && route !== 'team') {
      // SAC D14: the program, call audio on this server, money in the wallet, calling on
      problems.push(
        ...(await aiRouteProblems(
          ctx.env,
          channel.accountId,
          program ? { kind: program.kind, id: program.id.toString() } : null,
          'inbound.aiProgram',
        )),
      );
      if ((patch.status ?? calling.status) !== 'enabled') {
        problems.push({
          path: 'calling.status',
          message: 'Turn on WhatsApp calling for this number first.',
        });
      }
    }
    const ring = patch.inbound?.ringUserIds;
    if (ring) {
      const eligible = new Set(
        (await usersWithPermission(channel.accountId, 'calls.answer')).map((u) =>
          u.userId.toString(),
        ),
      );
      ring.forEach((id, i) => {
        if (!eligible.has(id)) {
          problems.push({
            path: `inbound.ringUserIds.${String(i)}`,
            message: 'Not a team member who can answer calls',
          });
        }
      });
      if (new Set(ring).size !== ring.length) {
        problems.push({ path: 'inbound.ringUserIds', message: 'Listed twice' });
      }
    }
    if (problems.length) throw new ValidationError(problems);
  };

  /** The Meta part of a patch (only fields that change Meta's settings). */
  const metaUpdate = (
    calling: WaCalling,
    patch: CallingSettingsPatchInput,
  ): MetaCallingSettingsUpdate | null => {
    const out: MetaCallingSettingsUpdate = {};
    if (patch.status && patch.status !== calling.status) {
      out.status = patch.status === 'enabled' ? 'ENABLED' : 'DISABLED';
    }
    if (patch.callIconVisibility && patch.callIconVisibility !== calling.callIconVisibility) {
      out.callIconVisibility = patch.callIconVisibility;
    }
    if (patch.iconCountries) out.iconCountries = [...new Set(patch.iconCountries)];
    if (patch.callHours) {
      out.callHours = {
        status: patch.callHours.enabled ? 'ENABLED' : 'DISABLED',
        timezoneId: patch.callHours.timezone,
        weekly: patch.callHours.weekly,
        holidays: patch.callHours.holidays,
      };
    }
    if (
      patch.callbackPermission !== undefined &&
      patch.callbackPermission !== calling.callbackPermission
    ) {
      out.callbackPermissionStatus = patch.callbackPermission ? 'ENABLED' : 'DISABLED';
    }
    return Object.keys(out).length ? out : null;
  };

  const updateCalling = async (
    actor: WaActor,
    accountId: Types.ObjectId,
    channelId: string,
    patch: CallingSettingsPatchInput,
  ): Promise<CallingView> => {
    const now = nowOf(ctx);
    const channel = await load(accountId, channelId);
    const calling = callingOf(channel);
    const unavailableReason = callingUnavailableReason(channel);
    if (patch.status === 'enabled' && unavailableReason) {
      throw new AppError('WHATSAPP_CALLING_UNAVAILABLE', undefined, [
        { path: 'status', message: unavailableReason },
      ]);
    }
    await validate(channel, patch, now);
    if (patch.status === 'enabled' && calling.status !== 'enabled') {
      const blocking = blockingProblem((await readinessCheck.read(channel)).items);
      if (blocking) {
        throw new ValidationError([
          { path: `readiness.${blocking.key}`, message: blocking.fix ?? blocking.detail },
        ]);
      }
    }
    const partner = callingViaOf(channel) === 'pinnacle';
    const changed = metaUpdate(calling, patch);
    // WPC D3: Pinnacle gets the whole `calling` object on every write
    const forMeta = changed && partner ? partnerBody(calling, patch) : changed;
    if (forMeta) {
      const { token, api } = await callApi(channel._id);
      try {
        await withCallErrors(() =>
          api.updateCallingSettings(token, channel.phoneNumberId ?? '', forMeta),
        );
      } catch (err) {
        const via = callingViaOf(channel);
        // PN (D15) / WPC D4: the partner refused calling for this number (404 / unsupported)
        if (via === 'pinnacle' && isPartnerCallingUnsupported(err)) {
          const message = partnerMessageOf(err);
          await markPartnerUnsupported(channel, message);
          throw new AppError(
            'WA_PROVIDER_UNSUPPORTED',
            undefined,
            message ? [{ path: 'calling', message }] : undefined,
          );
        }
        // WPC D10: Pinnacle answered `status: failed` — show its words, keep our row
        if (via === 'pinnacle' && isPartnerRefusal(err)) {
          const message = partnerMessageOf(err) ?? 'Pinnacle refused the change';
          await WhatsAppChannelModel.updateOne(
            { _id: channel._id },
            { $set: { 'calling.lastError': maskPartnerText(`Pinnacle: ${message}`) } },
          );
          throw new AppError('WA_PARTNER_CALLING_FAILED', undefined, [
            { path: 'calling', message },
          ]);
        }
        // WPC: Meta's own error relayed by Pinnacle — keep its words on the number too
        if (via === 'pinnacle') {
          const message = partnerMessageOf(err);
          if (message) {
            await WhatsAppChannelModel.updateOne(
              { _id: channel._id },
              {
                $set: {
                  'calling.lastError': maskPartnerText(`WhatsApp (via Pinnacle): ${message}`),
                },
              },
            );
          }
        }
        // PMC (D14): Meta no longer accepts the token of this managed number's calls
        if (via === 'meta_direct' && isMetaTokenInvalid(err)) {
          await markMetaCallingBroken(channel);
          throw new AppError('WA_META_CALLING_BROKEN');
        }
        throw err;
      }
    }
    const set: Record<string, unknown> = { 'calling.unavailableReason': unavailableReason };
    if (patch.status) set['calling.status'] = unavailableReason ? 'unavailable' : patch.status;
    if (patch.callIconVisibility) set['calling.callIconVisibility'] = patch.callIconVisibility;
    if (patch.iconCountries) set['calling.iconCountries'] = [...new Set(patch.iconCountries)];
    if (patch.callHours) set['calling.callHours'] = patch.callHours;
    if (patch.callbackPermission !== undefined) {
      set['calling.callbackPermission'] = patch.callbackPermission;
    }
    if (patch.permissionRequestBody)
      set['calling.permissionRequestBody'] = patch.permissionRequestBody;
    if (patch.inbound?.route) set['calling.inbound.route'] = patch.inbound.route;
    if (patch.inbound?.aiProgram !== undefined) {
      set['calling.inbound.aiProgram'] = patch.inbound.aiProgram
        ? { kind: patch.inbound.aiProgram.kind, id: new Types.ObjectId(patch.inbound.aiProgram.id) }
        : null;
    }
    if (patch.inbound?.ringTimeoutSec !== undefined) {
      set['calling.inbound.ringTimeoutSec'] = patch.inbound.ringTimeoutSec;
    }
    if (patch.inbound?.ringUserIds !== undefined) {
      set['calling.inbound.ringUserIds'] = patch.inbound.ringUserIds
        ? patch.inbound.ringUserIds.map((id) => new Types.ObjectId(id))
        : null;
    }
    if (forMeta) set['calling.lastError'] = null;
    if (forMeta && partner) {
      set['calling.syncedAt'] = now;
      set['calling.settingsSource'] = 'partner_write';
    }
    let updated = await save(channel._id, set);
    // WPC D2: no read-back on Pinnacle (it has no GET) — the `success` answer is the truth
    if (forMeta && !partner) {
      // WhatsApp may answer success and not apply it: store what it reports and compare
      updated = await syncCalling(updated, { throwOnError: true });
      const notApplied = readBackMismatch(forMeta, callingOf(updated), unavailableReason !== null);
      if (notApplied.length) {
        await save(channel._id, { 'calling.lastError': NOT_APPLIED });
        getLogger().warn(
          { channelId: channel._id.toString(), fields: notApplied },
          'whatsapp calling: settings not applied by WhatsApp',
        );
        throw new AppError(
          'CALLING_SETTINGS_NOT_APPLIED',
          undefined,
          notApplied.map((path) => ({ path, message: 'Not applied by WhatsApp' })),
        );
      }
    }
    const fields = Object.keys(patch).flatMap((k) =>
      k === 'inbound' ? Object.keys(patch.inbound ?? {}).map((f) => `inbound.${f}`) : [k],
    );
    await auditChannel(updated, 'whatsapp.calling_settings_updated', actor, {
      fields,
      callingStatus: callingOf(updated).status,
    });
    return callingView(updated, now);
  };

  /** Manual sync (route) — Meta errors are mapped and thrown. */
  const syncNow = async (accountId: Types.ObjectId, channelId: string): Promise<CallingView> => {
    const channel = await load(accountId, channelId);
    return callingView(await syncCalling(channel, { throwOnError: true }), nowOf(ctx));
  };

  /** Owners / admins get the bell (+ e-mail) when Meta pauses calling on the number. */
  const notifyRestricted = async (channel: WhatsAppChannelDoc, r: WaCallingRestriction) => {
    const spec = CALLING_NOTIFICATIONS['whatsapp.calling_restricted'];
    const until = r.expiresAt
      ? ` until ${r.expiresAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : '';
    const reason = r.type.startsWith('RESTRICTED_BUSINESS')
      ? `business calls are paused${until}`
      : `customer calls are limited${until}`;
    try {
      const recipients = await usersWithPermission(channel.accountId, 'whatsapp.calling.manage');
      await notify({
        accountId: channel.accountId,
        userIds: recipients.map((u) => u.userId),
        type: 'whatsapp.calling_restricted',
        title: spec.title,
        body: `WhatsApp paused calling on ${numberName(channel)}: ${reason}.`,
        link: NUMBERS_LINK,
      });
      if (!recipients.length) return;
      const account = await AccountModel.findById(channel.accountId)
        .select({ name: 1 })
        .lean<{ name: string }>();
      for (const u of recipients) {
        await getEmail().enqueue(
          'whatsapp.calling_restricted',
          u.email,
          {
            accountName: account?.name ?? 'Your account',
            label: channel.label,
            phoneLast4: phoneLast4(channel.displayPhoneNumber),
            reason,
            numbersUrl: `${ctx.env.FRONTEND_URL.replace(/\/+$/, '')}${NUMBERS_LINK}`,
          },
          {
            dedupeKey: `wa-calling-restricted-${channel._id.toString()}-${r.type}-${String(r.expiresAt?.getTime() ?? 0)}-${u.userId.toString()}`,
          },
        );
      }
    } catch (err) {
      getLogger().error(
        { err, channelId: channel._id.toString() },
        'whatsapp calling: notification failed',
      );
    }
  };

  /**
   * Calling `account_update` events (true = handled here, so Phase 9 doesn't restrict
   * the whole number): a restriction is stored + bell + audit; a lifted one is removed;
   * warnings (violations) are audited.
   */
  const onAccountUpdate = async (
    channel: WhatsAppChannelDoc,
    v: {
      event: string;
      restriction_info?: { restriction_type: string; expiration?: number | null }[] | null;
      violation_info?: { violation_type?: string | null } | null;
    },
  ): Promise<boolean> => {
    const calling = (v.restriction_info ?? []).filter((r) =>
      isCallingRestrictionType(r.restriction_type),
    );
    const violation = v.violation_info?.violation_type ?? null;
    const isCallingViolation = Boolean(violation?.includes('CALL'));
    if (!calling.length && !isCallingViolation) return false;
    if (v.event === 'ACCOUNT_VIOLATION' || !calling.length) {
      await auditChannel(channel, 'whatsapp.calling_restricted', SYSTEM_ACTOR, {
        warning: violation,
      });
      return true;
    }
    const current = callingOf(channel).restrictions.filter(
      (r) => !calling.some((c) => c.restriction_type === r.type),
    );
    const added = calling.map((r) => ({
      type: r.restriction_type,
      reason: null,
      expiresAt: r.expiration ? new Date(r.expiration * 1000) : null,
    }));
    const updated = await save(channel._id, { 'calling.restrictions': [...current, ...added] });
    for (const r of added) {
      await auditChannel(updated, 'whatsapp.calling_restricted', SYSTEM_ACTOR, {
        type: r.type,
        until: r.expiresAt?.toISOString() ?? null,
      });
      await notifyRestricted(updated, r);
    }
    return true;
  };

  /** `account_settings_update`: Meta changed the call settings → read them again. */
  const onSettingsWebhook = async (channel: WhatsAppChannelDoc, value?: unknown): Promise<void> => {
    if (callingViaOf(channel) !== 'pinnacle') {
      await syncCalling(channel);
      return;
    }
    // WPC D2: the relayed `account_settings_update` carries the calling block — apply it
    const parsed = settingsWebhookSchema.safeParse(value);
    const block = parsed.success ? parsed.data.phone_number_settings.calling : null;
    if (!block) {
      await syncPartnerCalling(channel);
      return;
    }
    const meta = toCallingSettings(block);
    const calling = callingOf(channel);
    const reason = callingUnavailableReason(channel);
    const hours: CallHours = meta.callHours
      ? {
          enabled: meta.callHours.status === 'ENABLED',
          timezone: meta.callHours.timezoneId,
          weekly: meta.callHours.weekly,
          holidays: meta.callHours.holidays,
        }
      : calling.callHours;
    await save(channel._id, {
      'calling.status': ourStatus(meta.status, reason !== null, calling.status),
      'calling.unavailableReason': reason,
      ...(meta.callIconVisibility
        ? {
            'calling.callIconVisibility':
              meta.callIconVisibility === 'DISABLE_ALL' ? 'DISABLE_ALL' : 'DEFAULT',
          }
        : {}),
      'calling.callHours': callHoursProblems(hours).length ? calling.callHours : hours,
      ...(meta.callbackPermissionStatus
        ? { 'calling.callbackPermission': meta.callbackPermissionStatus === 'ENABLED' }
        : {}),
      ...(meta.restrictions.length ? { 'calling.restrictions': mergeRestrictions(meta) } : {}),
      'calling.syncedAt': nowOf(ctx),
      'calling.settingsSource': 'partner_write',
    });
  };

  /** Daily job (04:20 IST): every connected number that may call. */
  const syncAll = async (): Promise<{ synced: number }> => {
    const channels = await WhatsAppChannelModel.find({
      status: { $in: ['connected', 'action_needed'] },
      phoneNumberId: { $type: 'string' },
      mode: 'cloud_api',
    })
      .limit(5_000)
      .lean<WhatsAppChannelDoc[]>();
    let synced = 0;
    for (const c of channels) {
      const after = await syncCalling(c);
      if (after !== c) synced += 1;
    }
    return { synced };
  };

  return {
    getCalling,
    readiness,
    updateCalling,
    syncCalling,
    syncNow,
    onAccountUpdate,
    onSettingsWebhook,
    syncAll,
  };
};

export type CallingSettingsService = ReturnType<typeof createCallingSettings>;
