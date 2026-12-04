import { Types } from 'mongoose';

import { CALL_LIMITS, CALL_LINES, WHATSAPP_CALL_LIMITS } from '../../config/limits';
import {
  type MetaCallEvent,
  type MetaCallsValue,
  callDurationSec,
  callsValueSchema,
  isMetaApiError,
} from '../../core/meta';
import { notifyAccount, notifyRing, notifyUser } from '../../core/realtime/notify';
import { onlineUsers } from '../../core/realtime/presence';
import type { WsTicketService } from '../../core/realtime/ws-tickets';
import type { StorageProvider } from '../../core/storage';
import type { MediaAttachInput, AttachResult } from '../../core/telephony/media-server';
import { MEDIA_CLOSE } from '../../core/telephony/media-server';
import type { CallLeg } from '../../core/telephony/types';
import { WhatsAppCallLeg } from '../../core/telephony/whatsapp/leg';
import { forMeta } from '../../core/telephony/whatsapp/meta-sdp';
import { WhatsAppPeer, type PeerOptions } from '../../core/telephony/whatsapp/peer';
import { describeSdp } from '../../core/telephony/whatsapp/sdp';
import type { Clock } from '../../core/voice/clock';
import { systemClock } from '../../core/voice/clock';
import type { TtsCache } from '../../core/voice/tts-cache';
import { isDuplicateKeyError } from '../../db/errors';
import {
  AccountModel,
  DEFAULT_ACCOUNT_SETTINGS,
  DEFAULT_WHATSAPP_CALLING_SETTINGS,
  type AccountWhatsAppCallingSettings,
} from '../../db/models/account.model';
import {
  CallModel,
  LIVE_CALL_STATUSES,
  type CallDoc,
  type CallEndReason,
  type CallSource,
  type MissedReason,
} from '../../db/models/call.model';
import { ContactModel, type ContactDoc } from '../../db/models/contact.model';
import { ConversationModel, type ConversationDoc } from '../../db/models/conversation.model';
import { MetaWebhookEventModel } from '../../db/models/meta-webhook-event.model';
import { UserModel } from '../../db/models/user.model';
import {
  defaultCalling,
  WA_ACTIVE_STATUSES,
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../db/models/whatsapp-channel.model';
import { stringEq } from '../../db/partial-match';
import { AppError, NotFoundError } from '../../shared/errors/app-error';
import type { Logger } from '../../shared/logger';
import { recordAudit, type AuditActorInput } from '../audit/audit.service';
import type { CallBillingPort } from '../calls/billing';
import { issueMediaTicket } from '../calls/media-tickets';
import type { CallRegistry } from '../calls/registry';
import type { ScriptChoice } from '../calls/scripts';
import { CallSession, type CallEndedSummary } from '../calls/session';
import { findOrCreateWhatsAppContact } from '../inbox/contacts';
import type { InboxContext } from '../inbox/context';
import { touchLastMessage, upsertConversation } from '../inbox/conversation-store';
import { emitConversation, emitMessageCreated } from '../inbox/events';
import { blankContent, insertMessage } from '../inbox/message-store';
import { notify, usersWithPermission } from '../notifications/notifications.service';
import { publishCallCompleted } from '../webhooks/publish';
import { callingViaOf, openSecret } from '../whatsapp/context';
import { noteProviderError } from '../whatsapp/provider-alerts';

import { activeRestrictions } from './availability';
import { LATE_TERMINATE_GRACE_MS, quoteCall, WhatsAppCallBilling, type CallQuote } from './billing';
import { BridgeScript } from './bridge';
import type { BusMessage, CallCommand, CallControlBus } from './bus';
import { assertDial } from './dial-guard';
import { callError, type metaCallErrorOf } from './errors';
import { HandoffScript } from './handoff';
import { recordMetaCallError } from './meta-errors';
import type { CallPermissionsService } from './permissions.service';
import type { CallProgram } from './program';
import { selectRingTargets, withinCallHours } from './routing';
import { callingApiOf, type CallingDeps } from './settings.service';
import { TeamThenAiScript } from './team-then-ai';

/**
 * WhatsApp calls (PHASE_12_PLAN §1f, PHASE_12_PROMPT T12.6). This process owns the
 * media of the calls it placed: the `WhatsAppCallLeg`, the Phase 7 `CallSession`
 * (AI script or the agent bridge), the holds and the end. Meta's webhooks reach it
 * through the call bus (fast path + worker, both idempotent by event id and by the
 * session's own state). Never logs SDP, phones, names or digits.
 */
export interface WhatsAppCallsDeps extends CallingDeps {
  bus: CallControlBus;
  permissions: CallPermissionsService;
  inbox: InboxContext;
  logger: Logger;
  registry: CallRegistry;
  tts: Pick<TtsCache, 'get'>;
  storage: StorageProvider | undefined;
  recordingDir: string;
  /** Phase 7 program of an AI call (flow host / AI agent). */
  scriptFor: (call: CallDoc) => Promise<ScriptChoice>;
  tickets?: Pick<WsTicketService, 'issue'>;
  peer?: Omit<PeerOptions, 'role'>;
  clock?: Clock;
  /** Tests: a shorter ring before `not_answered` (default `bicRingTimeoutSec`). */
  bicRingTimeoutSec?: number;
  /** Shared WS presence in production; injectable for loopback integration tests. */
  onlineUsers?: (accountId: string) => Promise<string[]>;
}

export interface CallActor extends AuditActorInput {
  accountId: Types.ObjectId;
  userId: Types.ObjectId;
  impersonatorId?: Types.ObjectId | null;
  /** SAC: the login-as mode when `impersonatorId` is set (absent = view). */
  impersonationMode?: 'view' | 'act' | 'full' | null;
  ip?: string | null;
}

interface LiveCall {
  direction: 'in' | 'out';
  callId: string;
  accountId: string;
  waCallId: string | null;
  /** WCE: an incoming call's caller (WhatsApp id or BSUID) — Pinnacle's `to` on pre_accept / accept. */
  callerWaId: string | null;
  channel: WhatsAppChannelDoc;
  contactId: Types.ObjectId;
  conversationId: Types.ObjectId;
  mode: 'ai' | 'human';
  /** The AI program kind: an agent hears the "no one free" line after a failed transfer. */
  programKind: 'flow' | 'agent' | null;
  peer: WhatsAppPeer;
  leg: WhatsAppCallLeg;
  session: CallSession | null;
  billing: WhatsAppCallBilling;
  bridge: BridgeScript | null;
  agentUserId: Types.ObjectId | null;
  answerApplied: boolean;
  answered: boolean;
  appliedEvents: Set<string>;
  metaDuration: number | null;
  summary: CallEndedSummary | null;
  outcomeNotified?: boolean;
  settleTimer: NodeJS.Timeout | null;
  settlement?: Promise<void>;
  endTask?: Promise<void>;
  answerSdp: string | null;
  terminated: boolean;
  handoff: HandoffScript | null;
  ring: Ring | null;
}

interface Ring {
  id: string;
  targets: string[];
  until: number;
  winner: string | null;
  timer: unknown;
  transfer: boolean;
  resolve: (connected: boolean) => void;
}

const PROVIDER = 'whatsapp' as const;
/** CM: how long a full node waits for another node's claim before refusing a call. */
const BUSY_REFUSAL_WAIT_MS = 3_000;

const ringAction = (command: CallCommand): boolean =>
  command.action === 'answer' || command.action === 'decline';

/** An agent program resumes with this after nobody took the transfer (a flow uses its failure exit). */
export const NO_AGENT_LINE =
  'Abhi koi team member free nahi hai. Main aapki madad karti hoon. / No team member is free right now, I will help you.';

/** Wallet empty on a human call: the agent gets 30 s, then the call ends (plan §1i). */
const HUMAN_WALLET_GRACE_MS = 30_000;

/** SAC D15: why an incoming WhatsApp call was missed (the Calls → Missed reasons). */
export const missedReasonOf = (reason: CallEndReason): MissedReason => {
  if (reason === 'wallet_empty') return 'wallet_low';
  if (reason === 'outside_call_hours') return 'after_hours';
  if (reason === 'no_agent_available') return 'no_agents';
  if (reason === 'customer_hangup') return 'caller_hung_up';
  return 'no_answer';
};

/**
 * WCF: the number a `calls` event belongs to — an active row of that phone number id, like the
 * webhook worker's `routeEvent`. An old disconnected row of the same number (re-added as a
 * managed number) must never take the call: it has no token and calling off, so the call was
 * refused as "calling paused" and nobody was rung.
 */
export const inboundChannelFor = (phoneNumberId: string) =>
  WhatsAppChannelModel.findOne({ phoneNumberId, status: { $in: WA_ACTIVE_STATUSES } })
    .sort({ updatedAt: -1 })
    .lean<WhatsAppChannelDoc>();

/** SAC-T12: a connect Meta never answered (callId → marker, 2 minutes). */
const UNCERTAIN_TTL_SEC = 120;
const uncertainKey = (callId: string) => `call:wa:uncertain:${callId}`;
/**
 * WCE live: Meta's events of an outgoing call that came before we knew its call id. Meta
 * sends `connect` (our SDP answer) right after the connect request; through Pinnacle the
 * request's own answer (the call id) can arrive later than Meta's webhook.
 */
const EARLY_TTL_SEC = 120;
const earlyKey = (waCallId: string) => `call:wa:early:${waCallId}`;

export const createWhatsAppCalls = (deps: WhatsAppCallsDeps) => {
  /**
   * PMC (D5): the client + token for a calling API of a number — Meta Graph for a managed
   * number with Meta calling on, the number's own provider otherwise.
   */
  const callApi = (channelId: Types.ObjectId | string) => callingApiOf(deps, channelId);
  const { ctx } = deps;
  const clock = deps.clock ?? systemClock;
  const live = new Map<string, LiveCall>();
  const endedListeners = new Set<(summary: CallEndedSummary) => Promise<void>>();
  const byWaCall = new Map<string, LiveCall>();

  const capacity = () => ({ active: live.size, max: ctx.env.WA_MEDIA_MAX_CALLS });

  // hangups from any process (POST /calls/:id/hangup) reach the session here
  deps.bus.onHangup(async (callId) => {
    const call = live.get(callId);
    if (!call?.session || call.session.ended) return false;
    await call.session.end('customer_hangup');
    return true;
  });

  const timeline = (callId: string, event: string, data?: Record<string, unknown>) =>
    CallModel.updateOne(
      { _id: new Types.ObjectId(callId) },
      {
        $push: {
          'whatsapp.timeline': {
            event,
            at: new Date(clock.now()),
            ...(data ? { data } : {}),
          },
        },
      },
    );

  const storeMetaFailure = async (
    channel: WhatsAppChannelDoc,
    callId: string,
    op: Parameters<typeof metaCallErrorOf>[1],
    err: unknown,
  ) => {
    const via = callingViaOf(channel);
    const shape = await recordMetaCallError(ctx, { channel, callId, op, err, via });
    await CallModel.updateOne(
      { _id: new Types.ObjectId(callId) },
      {
        $set: {
          error: {
            code: 'META_API_ERROR',
            meta: {
              op: shape.op,
              metaCode: shape.metaCode,
              metaSubcode: shape.metaSubcode,
              type: shape.type,
              message: shape.message.slice(0, 300),
              fbtraceId: shape.fbtraceId,
              at: new Date(clock.now()),
            },
          },
        },
        $push: {
          'whatsapp.timeline': {
            event: 'meta_error',
            at: new Date(clock.now()),
            data: { op: shape.op, metaCode: shape.metaCode },
          },
        },
      },
    ).catch(() => undefined);
    return shape;
  };

  const loadChannel = async (accountId: Types.ObjectId, channelId: string) => {
    const channel = await WhatsAppChannelModel.findOne({
      _id: new Types.ObjectId(channelId),
      accountId,
    }).lean<WhatsAppChannelDoc>();
    if (!channel) throw new NotFoundError('WhatsApp number not found');
    return channel;
  };

  const callingSettings = async (
    accountId: Types.ObjectId,
  ): Promise<AccountWhatsAppCallingSettings & { recordingNotice: string }> => {
    const account = await AccountModel.findById(accountId)
      .select({ 'settings.whatsappCalling': 1, 'settings.recordingNotice': 1 })
      .lean<{
        settings?: {
          whatsappCalling?: Partial<AccountWhatsAppCallingSettings>;
          recordingNotice?: string;
        };
      }>();
    return {
      ...DEFAULT_WHATSAPP_CALLING_SETTINGS,
      recordingNotice:
        account?.settings?.recordingNotice ?? DEFAULT_ACCOUNT_SETTINGS.recordingNotice,
      ...account?.settings?.whatsappCalling,
    };
  };

  const peerOptions = (): PeerOptions => ({
    role: 'business',
    ...(deps.peer ?? {
      bindAddress: ctx.meta.provider === 'fake' ? '127.0.0.1' : '0.0.0.0',
      publicIp: ctx.env.WA_MEDIA_PUBLIC_IP ?? null,
      portRange: [ctx.env.WA_MEDIA_PORT_MIN, ctx.env.WA_MEDIA_PORT_MAX] as [number, number],
      stunUrls: ctx.meta.provider === 'fake' ? [] : [...ctx.env.WA_STUN_URLS],
      ...(ctx.meta.provider !== 'fake' && ctx.env.WA_TURN_URLS.length
        ? {
            turn: {
              urls: [...ctx.env.WA_TURN_URLS],
              username: ctx.env.WA_TURN_USERNAME,
              credential: ctx.env.WA_TURN_CREDENTIAL,
            },
          }
        : {}),
    }),
  });

  /** Human calls: a refused extension gives the agent 30 s (warning on the call bar), then ends. */
  const humanBilling = (
    inner: WhatsAppCallBilling,
    call: () => LiveCall | undefined,
  ): CallBillingPort => {
    let graceUntil: number | null = null;
    return {
      get holdId() {
        return inner.holdId;
      },
      needsExtension: (s) => inner.needsExtension(s),
      async extend() {
        if (graceUntil !== null) return clock.now() < graceUntil;
        if (await inner.extend()) return true;
        graceUntil = clock.now() + HUMAN_WALLET_GRACE_MS;
        call()?.bridge?.['agent']?.notify({
          type: 'wallet.empty_warning',
          endsInSec: HUMAN_WALLET_GRACE_MS / 1000,
        });
        return true;
      },
      settle: (usage) => inner.settle(usage),
      release: (reason) => inner.release(reason),
    };
  };

  /* ── after the end: the call charge, the bubble, the permission streak ── */

  const outcomeOf = (s: CallEndedSummary): 'completed' | 'no_answer' | 'rejected' | 'failed' =>
    s.endReason === 'rejected_by_customer'
      ? 'rejected'
      : s.durationSec > 0 || s.status === 'completed'
        ? 'completed'
        : s.endReason === 'not_answered' || s.endReason === 'no_answer'
          ? 'no_answer'
          : 'failed';

  const bubble = async (call: LiveCall, s: CallEndedSummary, answered: boolean) => {
    try {
      const conversation = await ConversationModel.findById(
        call.conversationId,
      ).lean<ConversationDoc>();
      if (!conversation) return;
      const message = await insertMessage(conversation, {
        ...blankContent('call'),
        direction: call.direction,
        origin: 'system',
        status: 'sent',
        at: new Date(clock.now()),
        call: {
          callId: new Types.ObjectId(call.callId),
          direction: call.direction,
          outcome: answered ? 'completed' : call.direction === 'in' ? 'missed' : outcomeOf(s),
          durationSec: s.durationSec,
          mode: call.mode,
        },
      });
      emitMessageCreated(message, { replyTo: null });
      const touched = await touchLastMessage(conversation._id, message);
      if (touched) emitConversation(touched);
    } catch (err) {
      deps.logger.warn({ err, callId: call.callId }, 'whatsapp call: bubble failed');
    }
  };

  /** Charges the call part once and writes the price on the call. */
  const settleCharge = (
    call: LiveCall,
    durationSec: number,
    source: 'meta' | 'ours',
  ): Promise<void> => {
    call.settlement ??= performSettlement(call, durationSec, source);
    return call.settlement;
  };
  const performSettlement = async (
    call: LiveCall,
    durationSec: number,
    source: 'meta' | 'ours',
  ) => {
    if (call.settleTimer) clearTimeout(call.settleTimer);
    call.settleTimer = null;
    try {
      const settled = await call.billing.settleCallPart(durationSec, source);
      const p = settled.price;
      await CallModel.updateOne(
        {
          _id: new Types.ObjectId(call.callId),
          'billing.whatsapp.status': { $nin: ['settled', 'released'] },
        },
        {
          $set: {
            'billing.whatsapp.pulses': p.pulses,
            'billing.whatsapp.metaCostMicros': p.metaCostMicros,
            'billing.whatsapp.markupMicros': p.markupMicros,
            'billing.whatsapp.platformFeeMicros': p.platformFeeMicros,
            'billing.whatsapp.status': call.billing.callHold ? 'settled' : 'free',
            'billing.whatsapp.durationSource': source,
            ...(source === 'meta' ? { 'whatsapp.metaDuration': durationSec } : {}),
          },
          $inc: { 'cost.telephonyMicros': p.totalMicros, 'cost.totalMicros': p.totalMicros },
        },
      );
    } catch (err) {
      deps.logger.error({ err, callId: call.callId }, 'whatsapp call: settle failed');
      delete call.settlement;
      return;
    }
    forget(call);
  };

  const forget = (call: LiveCall) => {
    if (call.summary && !call.outcomeNotified) {
      call.outcomeNotified = true;
      const summary = call.summary;
      void Promise.all([...endedListeners].map((fn) => fn(summary))).catch((err: unknown) =>
        deps.logger.error({ err, callId: call.callId }, 'whatsapp call: campaign outcome failed'),
      );
    }
    live.delete(call.callId);
    if (call.waCallId) {
      byWaCall.delete(call.waCallId);
      void deps.bus.release(call.waCallId).catch(() => undefined);
    }
    void deps.bus.releaseCall(call.callId).catch(() => undefined);
  };

  const onEnded = async (call: LiveCall, s: CallEndedSummary) => {
    call.summary = s;
    await CallModel.updateOne(
      { _id: new Types.ObjectId(call.callId) },
      { $set: { 'metrics.whatsapp': call.leg.metrics } },
    ).catch((err: unknown) => {
      deps.logger.warn({ err, callId: call.callId }, 'whatsapp call: metrics save failed');
    });
    if (call.agentUserId)
      await deps.bus.releaseAgent(call.accountId, call.agentUserId.toString(), call.callId);
    if (call.ring) finishRing(call, false, 'ended');
    const answered = call.answered;
    await bubble(call, s, answered);
    if (call.direction === 'in' && !answered) {
      // SAC D15: a missed WhatsApp call is a callback task on Calls → Missed (like phone calls)
      await CallModel.updateOne(
        { _id: call.callId, missed: null },
        {
          $set: {
            missed: {
              reason: missedReasonOf(s.endReason),
              callback: { status: 'open', doneBy: null, doneAt: null },
            },
          },
        },
      ).catch((err: unknown) =>
        deps.logger.warn({ err, callId: call.callId }, 'whatsapp call: missed save failed'),
      );
      const row = await CallModel.findById(call.callId)
        .select({ 'whatsapp.ringUserIds': 1 })
        .lean<CallDoc>();
      const rang = row?.whatsapp?.ringUserIds ?? [];
      // nobody was online to ring: everyone who could have answered (the number's ring
      // list when it has one) still hears about the missed customer
      const listed = (call.channel.calling ?? defaultCalling()).inbound.ringUserIds?.map(String);
      const ids = rang.length
        ? rang
        : (await usersWithPermission(new Types.ObjectId(call.accountId), 'calls.answer'))
            .map((u) => u.userId)
            .filter((id) => !listed || listed.includes(id.toString()));
      if (ids.length)
        await notify({
          accountId: new Types.ObjectId(call.accountId),
          userIds: ids,
          type: 'call.whatsapp_missed',
          title: 'Missed WhatsApp call',
          body: 'A customer called while no team member answered.',
          link: `/inbox/${call.conversationId.toString()}`,
        });
    }
    if (call.direction === 'out')
      await deps.permissions
        .onCallOutcome({
          accountId: new Types.ObjectId(call.accountId),
          channelId: call.channel._id,
          contactId: call.contactId,
          answered,
        })
        .catch((err: unknown) =>
          deps.logger.warn(
            { err, callId: call.callId },
            'whatsapp call: permission outcome failed',
          ),
        );
    if (!answered) {
      // never connected: the session released the holds, Meta bills nothing
      await CallModel.updateOne(
        { _id: new Types.ObjectId(call.callId) },
        { $set: { 'billing.whatsapp.status': call.billing.callHold ? 'released' : 'free' } },
      );
      forget(call);
      return;
    }
    if (call.metaDuration !== null) {
      await settleCharge(call, call.metaDuration, 'meta');
      return;
    }
    // Meta's terminate (with `duration`) is on its way; else our measured talk time
    call.settleTimer = setTimeout(
      () => void settleCharge(call, s.durationSec, 'ours'),
      LATE_TERMINATE_GRACE_MS,
    );
    call.settleTimer.unref();
  };

  /* ── Meta's events for a call this process owns ── */

  const endReasonOfTerminate = (
    call: LiveCall,
    e: MetaCallEvent,
    errors: unknown[],
  ): CallEndReason =>
    call.answered
      ? 'customer_hangup'
      : e.status === 'FAILED' && errors.length
        ? 'meta_failed'
        : 'not_answered';

  const applyEvent = async (call: LiveCall, eventId: string, value: MetaCallsValue) => {
    if (call.appliedEvents.has(eventId)) return;
    call.appliedEvents.add(eventId);
    for (const e of value.calls ?? []) {
      if (e.id !== call.waCallId) continue;
      if (e.event === 'connect' && e.session?.sdp_type === 'answer' && !call.answerApplied) {
        call.answerApplied = true;
        const failed = await call.peer.applyAnswer(e.session.sdp).then(
          () => null,
          (err: unknown) => {
            deps.logger.warn(
              { errName: (err as Error).name, callId: call.callId },
              'whatsapp call: answer not applied',
            );
            return (err as Error).name || 'Error';
          },
        );
        await timeline(call.callId, failed ? 'answer_failed' : 'connect', {
          answer: describeSdp(e.session.sdp),
          ...(failed ? { errName: failed } : {}),
        });
      }
      if (e.event === 'terminate') {
        call.terminated = true;
        const duration = callDurationSec(e);
        call.metaDuration = duration ?? 0;
        const errors = value.errors ?? e.errors ?? [];
        await CallModel.updateOne(
          { _id: new Types.ObjectId(call.callId) },
          {
            $set: {
              'whatsapp.metaStatus': e.status ?? null,
              'whatsapp.metaDuration': duration,
              'whatsapp.metaStartTime': e.start_time ? new Date(Number(e.start_time) * 1000) : null,
              'whatsapp.metaEndTime': e.end_time ? new Date(Number(e.end_time) * 1000) : null,
              'whatsapp.metaErrors': errors.flatMap((x) =>
                typeof x.code === 'number' ? [{ code: x.code }] : [],
              ),
            },
            $push: { 'whatsapp.timeline': { event: 'terminate', at: new Date(clock.now()) } },
          },
        );
        call.leg.endedByMeta();
        if (call.session && !call.session.ended) {
          await call.session.end(endReasonOfTerminate(call, e, errors));
        } else if (call.summary) {
          await settleCharge(call, call.metaDuration, 'meta');
        }
      }
    }
    for (const raw of value.statuses ?? []) {
      const st = raw as { id?: string; status?: string; type?: string };
      if (st.id !== call.waCallId || st.type !== 'call') continue;
      const status = (st.status ?? '').toUpperCase();
      await timeline(call.callId, status.toLowerCase());
      if (status === 'RINGING') call.leg.ringing();
      if (
        status === 'ACCEPTED' &&
        !call.answered &&
        !call.terminated &&
        !call.session?.ended &&
        call.direction === 'out'
      ) {
        call.answered = true;
        call.leg.answered();
      }
      if (status === 'REJECTED' && call.session && !call.session.ended) {
        call.leg.endedByMeta();
        await call.session.end('rejected_by_customer');
      }
    }
  };

  /** Loads a stored webhook event (the payload is sealed) → the calls value. */
  const loadEvent = async (eventId: string): Promise<MetaCallsValue | null> => {
    if (!Types.ObjectId.isValid(eventId)) return null;
    const row = await MetaWebhookEventModel.findById(eventId)
      .select('+payloadSealed')
      .lean<{ payloadSealed?: string; field: string }>();
    if (row?.field !== 'calls' || !row.payloadSealed) return null;
    const parsed = callsValueSchema.safeParse(
      JSON.parse(openSecret(ctx, row.payloadSealed)) as unknown,
    );
    return parsed.success ? parsed.data : null;
  };

  /** WCE live: Meta's events that came before the connect request's answer (see `earlyKey`). */
  const replayEarly = async (call: LiveCall, waCallId: string) => {
    const ids = await ctx.redis.lrange(earlyKey(waCallId), 0, -1).catch(() => [] as string[]);
    if (!ids.length) return;
    await ctx.redis.del(earlyKey(waCallId)).catch(() => 0);
    await timeline(call.callId, 'early_events', { count: ids.length });
    for (const id of ids) {
      const value = await loadEvent(id);
      if (value) await applyEvent(call, id, value);
    }
  };

  const ownerHandler = (call: LiveCall) => async (message: BusMessage) => {
    if (message.type !== 'calls_event') return;
    const value = await loadEvent(message.eventId);
    if (value) await applyEvent(call, message.eventId, value);
  };

  /**
   * The worker's `calls` handler: each call event goes to its owner (the process with
   * the media). Without an owner (it ended / its process died) a terminate is stored
   * on the call for the reconciliation; user-initiated `connect` is T12.7's claim.
   */
  const onWebhook = async (
    _channel: WhatsAppChannelDoc,
    value: unknown,
    event?: { eventId: string },
  ) => {
    const parsed = callsValueSchema.safeParse(value);
    if (!parsed.success || !event) return;
    const ids = new Map<string, string>();
    for (const e of parsed.data.calls ?? []) ids.set(e.id, e.event);
    for (const s of parsed.data.statuses ?? []) {
      const st = s as { id?: string; status?: string };
      if (st.id) ids.set(st.id, (st.status ?? '').toUpperCase());
    }
    for (const [waCallId, kind] of ids) {
      const where = await deps.bus.toOwner(waCallId, {
        type: 'calls_event',
        eventId: event.eventId,
        waCallId,
        kind,
      });
      if (where !== 'no_owner') continue;
      const outgoing =
        (parsed.data.calls ?? []).some(
          (e) => e.id === waCallId && e.direction === 'BUSINESS_INITIATED',
        ) || (parsed.data.statuses ?? []).some((st) => (st as { id?: string }).id === waCallId);
      if (outgoing) {
        // kept for the outgoing call that doesn't know its id yet (replayed once it does)
        await ctx.redis
          .multi()
          .rpush(earlyKey(waCallId), event.eventId)
          .expire(earlyKey(waCallId), EARLY_TTL_SEC)
          .exec()
          .catch(() => undefined);
        const again = await deps.bus.toOwner(waCallId, {
          type: 'calls_event',
          eventId: event.eventId,
          waCallId,
          kind,
        });
        if (again !== 'no_owner') continue;
      }
      // SAC-T12: an outbound call we gave up on (Meta never answered our connect) rings
      // after all — end it at Meta so the customer isn't left with a call nobody is on
      const late = (parsed.data.statuses ?? []).find(
        (st) => (st as { id?: string }).id === waCallId,
      ) as { biz_opaque_callback_data?: string | null; status?: string } | undefined;
      const ours = late?.biz_opaque_callback_data;
      if (
        ours &&
        (late.status ?? '').toUpperCase() !== 'REJECTED' &&
        (await ctx.redis.del(uncertainKey(ours)).catch(() => 0)) === 1
      ) {
        await CallModel.updateOne(
          { _id: ours, 'whatsapp.waCallId': null },
          {
            $set: { 'whatsapp.waCallId': waCallId },
            $push: {
              'whatsapp.timeline': { event: 'late_terminate', at: new Date(clock.now()) },
            },
          },
        ).catch(() => undefined);
        try {
          const { token, api } = await callApi(_channel._id);
          await api.terminateCall(token, _channel.phoneNumberId ?? '', waCallId);
        } catch (err) {
          await storeMetaFailure(_channel, ours, 'calls.terminate', err);
          deps.logger.warn({ err, callId: ours }, 'whatsapp call: late terminate failed');
        }
        continue;
      }
      const term = (parsed.data.calls ?? []).find(
        (e) => e.id === waCallId && e.event === 'terminate',
      );
      if (term) {
        await ctx.redis.set(
          `call:wa:ended:${waCallId}`,
          '1',
          'EX',
          WHATSAPP_CALL_LIMITS.claimTtlSec,
        );
        await CallModel.updateOne(
          { 'whatsapp.waCallId': stringEq(waCallId) },
          {
            $set: {
              'whatsapp.metaStatus': term.status ?? null,
              'whatsapp.metaDuration': callDurationSec(term),
            },
          },
        );
      }
      const incoming = (parsed.data.calls ?? []).find(
        (e) => e.id === waCallId && e.event === 'connect' && e.direction === 'USER_INITIATED',
      );
      if (incoming) await startInbound(_channel, incoming, parsed.data);
    }
  };

  /* ── outbound ── */

  const sourceOf = (mode: 'ai' | 'human', program: CallProgram | null): CallSource =>
    mode === 'human' || !program
      ? { kind: null }
      : program.kind === 'flow'
        ? {
            kind: 'flow',
            flowId: new Types.ObjectId(program.id),
          }
        : { kind: 'agent', agentId: new Types.ObjectId(program.id) };

  const startOutbound = async (
    actor: CallActor,
    input: {
      channelId: string;
      contactId: string;
      mode: 'ai' | 'human';
      program?: CallProgram | null;
      campaign?: {
        campaignId: string;
        campaignContactId: string;
        attempt: number;
        flowVersionId?: string | null;
        flowVersion?: number | null;
      };
      /** SAC-T8: a scheduled AI call's try (1-based) — a replay returns the same call. */
      scheduled?: { id: string; attempt: number };
    },
  ) => {
    if (input.scheduled) {
      const previous = await CallModel.findOne({
        accountId: actor.accountId,
        scheduledCallId: new Types.ObjectId(input.scheduled.id),
        attempt: input.scheduled.attempt,
      })
        .select({ _id: 1 })
        .lean();
      if (previous) return { callId: previous._id.toString() };
    }
    if (input.campaign) {
      const previous = await CallModel.findOne({
        accountId: actor.accountId,
        campaignContactId: input.campaign.campaignContactId,
        attempt: input.campaign.attempt,
      })
        .select({ _id: 1 })
        .lean();
      if (previous) return { callId: previous._id.toString() };
    }
    const now = new Date(clock.now());
    const channel = await loadChannel(actor.accountId, input.channelId);
    const contact = await ContactModel.findOne({
      _id: new Types.ObjectId(input.contactId),
      accountId: actor.accountId,
    }).lean<ContactDoc>();
    const program = input.mode === 'ai' ? (input.program ?? null) : null;
    await assertDial({
      now,
      whatsappEnabled: ctx.env.WHATSAPP_ENABLED,
      channel,
      contact,
      mode: input.mode,
      program,
      viewOnly: Boolean(actor.impersonatorId) && (actor.impersonationMode ?? 'view') === 'view',
      permission: () => deps.permissions.statusFor(actor.accountId, channel._id, input.contactId),
      capacity: capacity(),
      liveCalls: async () => (await deps.registry.liveCalls(actor.accountId.toString())).length,
      ignoreWindow: ctx.env.WA_CALL_WINDOW_IGNORED,
    });
    if (!contact) throw new NotFoundError('Contact not found');
    const waId = contact.whatsapp?.waId ?? contact.phoneE164.replace(/\D/g, '');
    const conversation =
      (await ConversationModel.findOne({
        accountId: actor.accountId,
        channelId: channel._id,
        waId,
      }).lean<ConversationDoc>()) ??
      (await upsertConversation({
        key: { accountId: actor.accountId, channelId: channel._id, waId },
        contactId: contact._id,
        source: 'outbound',
      }));
    const quote: CallQuote = await quoteCall({
      accountId: actor.accountId,
      phoneE164: contact.phoneE164,
      payer: channel.metaPayer,
      at: now,
    });
    const settings = await callingSettings(actor.accountId);
    const callId = new Types.ObjectId();
    if (
      input.mode === 'human' &&
      !(await deps.bus.claimAgent(
        actor.accountId.toString(),
        actor.userId.toString(),
        callId.toString(),
      ))
    )
      throw new AppError('CALL_AGENT_UNAVAILABLE');
    const permissionRow = await deps.permissions.loadRow(actor.accountId, channel._id, contact._id);
    const doc = await CallModel.create({
      _id: callId,
      accountId: actor.accountId,
      direction: 'outbound',
      provider: PROVIDER,
      from: `whatsapp:${channel._id.toString()}`,
      to: contact.phoneE164,
      mode: input.mode,
      source: {
        ...sourceOf(input.mode, program),
        ...(input.campaign && program?.kind === 'flow'
          ? {
              ...(input.campaign.flowVersion ? { flowVersionRef: input.campaign.flowVersion } : {}),
              flowVersionId: input.campaign.flowVersionId
                ? new Types.ObjectId(input.campaign.flowVersionId)
                : null,
            }
          : {}),
      },
      ...(input.scheduled
        ? {
            scheduledCallId: new Types.ObjectId(input.scheduled.id),
            attempt: input.scheduled.attempt,
          }
        : {}),
      ...(input.campaign
        ? {
            campaignId: input.campaign.campaignId,
            campaignContactId: input.campaign.campaignContactId,
            attempt: input.campaign.attempt,
          }
        : {}),
      contactId: contact._id,
      startedBy: actor.userId,
      // SAC D5: a superadmin full access session places the call as the owner
      actedBy: actor.impersonatorId
        ? { userId: actor.userId, impersonatorId: actor.impersonatorId }
        : null,
      agentUserId: input.mode === 'human' ? actor.userId : null,
      timestamps: { queuedAt: now },
      whatsapp: {
        channelId: channel._id,
        waCallId: null,
        direction: 'BUSINESS_INITIATED',
        conversationId: conversation._id,
        permissionId: permissionRow?._id ?? null,
        timeline: [{ event: 'queued', at: now }],
      },
      billing: {
        whatsapp: {
          payer: channel.metaPayer,
          market: quote.market,
          perMinuteMicros: quote.perMinuteMicros,
          status: 'held',
        },
      },
    });
    const call: CallDoc = doc.toObject({ transform: false });
    const billing = new WhatsAppCallBilling({
      accountId: actor.accountId.toString(),
      callId: callId.toString(),
      quote,
      charged: true,
      withAi: input.mode === 'ai',
      conversationId: conversation._id.toString(),
    });
    try {
      await billing.hold();
    } catch (err) {
      await CallModel.deleteOne({ _id: callId });
      if (input.mode === 'human')
        await deps.bus.releaseAgent(
          actor.accountId.toString(),
          actor.userId.toString(),
          callId.toString(),
        );
      throw err;
    }
    await CallModel.updateOne(
      { _id: callId },
      { $set: { holdId: billing.holdId ? new Types.ObjectId(billing.holdId) : null } },
    );

    const peer = new WhatsAppPeer(peerOptions());
    // eslint-disable-next-line prefer-const -- assigned below, read by the leg's terminate
    let entry!: LiveCall;
    const leg = new WhatsAppCallLeg({
      peer,
      clock,
      signaling: {
        terminate: async () => {
          if (!entry.waCallId) return;
          try {
            const { token, api } = await callApi(channel._id);
            await api.terminateCall(token, channel.phoneNumberId ?? '', entry.waCallId);
          } catch (err) {
            await storeMetaFailure(channel, entry.callId, 'calls.terminate', err);
            throw err;
          }
        },
        transfer: () => transferToTeam(entry),
      },
    });
    entry = {
      direction: 'out',
      callId: callId.toString(),
      accountId: actor.accountId.toString(),
      waCallId: null,
      callerWaId: null,
      channel,
      contactId: contact._id,
      conversationId: conversation._id,
      mode: input.mode,
      programKind: input.mode === 'ai' ? (program?.kind ?? null) : null,
      peer,
      leg,
      session: null,
      billing,
      bridge: input.mode === 'human' ? new BridgeScript() : null,
      agentUserId: input.mode === 'human' ? actor.userId : null,
      answerApplied: false,
      answered: false,
      appliedEvents: new Set(),
      metaDuration: null,
      summary: null,
      settleTimer: null,
      answerSdp: null,
      terminated: false,
      handoff: null,
      ring: null,
    };
    live.set(entry.callId, entry);
    await deps.registry.register(
      entry.callId,
      entry.accountId,
      clock.now(),
      CALL_LIMITS.registryTtlSec,
    );
    await deps.bus.ownCall(entry.callId);

    // the program (AI) or the bridge (human); a failing program ends as an engine error
    let choice: ScriptChoice;
    if (entry.bridge) {
      choice = { script: entry.bridge, voice: 'coral', language: 'hinglish' };
    } else {
      try {
        choice = await deps.scriptFor(call);
      } catch (err) {
        await billing.release('engine_error');
        await peer.close();
        await deps.registry.unregister(entry.callId, entry.accountId);
        await CallModel.updateOne(
          { _id: callId },
          {
            $set: {
              status: 'failed',
              endReason: 'engine_error',
              'timestamps.endedAt': new Date(clock.now()),
              'billing.whatsapp.status': 'released',
            },
          },
        );
        forget(entry);
        throw err;
      }
      entry.handoff = new HandoffScript(choice.script);
      choice = { ...choice, script: entry.handoff };
    }
    const session = new CallSession({
      call: { ...call, provider: PROVIDER },
      leg,
      clock,
      logger: deps.logger,
      tts: deps.tts,
      storage: deps.storage,
      registry: deps.registry,
      billing:
        entry.mode === 'human' ? humanBilling(billing, () => live.get(entry.callId)) : billing,
      script: choice.script,
      recordingDir: deps.recordingDir,
      recording: { enabled: settings.recordCalls, notice: settings.recordingNotice },
      voice: choice.voice,
      language: choice.language,
      maxDurationSec: Math.min(
        settings.maxCallMinutes * 60,
        choice.maxDurationSec ?? CALL_LIMITS.maxCallSecHard,
      ),
      answerTimeout: {
        sec: deps.bicRingTimeoutSec ?? WHATSAPP_CALL_LIMITS.bicRingTimeoutSec,
        reason: 'not_answered',
      },
      onEnded: (summary) => {
        entry.endTask = onEnded(entry, summary).catch((err: unknown) => {
          deps.logger.error(
            { errName: (err as Error).name, callId: entry.callId },
            'whatsapp call: completion failed',
          );
        });
      },
    });
    entry.session = session;

    // Meta: connect with our offer (bizOpaque = our call id)
    let waCallId: string | null = null;
    try {
      const rawOffer = await peer.createOffer();
      const offer = WHATSAPP_CALL_LIMITS.metaSdpStrict
        ? forMeta(rawOffer, 'offer', { publicIp: ctx.env.WA_MEDIA_PUBLIC_IP ?? null })
        : rawOffer;
      if (WHATSAPP_CALL_LIMITS.metaSdpStrict) {
        await timeline(entry.callId, 'sdp_shape', {
          before: describeSdp(rawOffer),
          after: describeSdp(offer),
          kind: 'offer',
          iceGatheringTimedOut: peer.iceGatheringTimedOut,
        });
      }
      const { token, api } = await callApi(channel._id);
      const started = await api.startCall(token, channel.phoneNumberId ?? '', {
        to: waId,
        sdpOffer: offer,
        bizOpaque: entry.callId,
      });
      waCallId = started.waCallId;
    } catch (err) {
      // PN (D13): the partner wallet is empty (managed numbers) — superadmins hear about it
      await noteProviderError(ctx, channel._id, err);
      const mapped = callError(err, undefined, 'calls.connect');
      const diagnostic = await storeMetaFailure(channel, entry.callId, 'calls.connect', err);
      if (waCallId) {
        const { token, api } = await callApi(channel._id).catch(() => ({ token: '', api: null }));
        if (api) {
          try {
            await api.rejectCall(token, channel.phoneNumberId ?? '', waCallId);
          } catch (rejectErr) {
            await storeMetaFailure(channel, entry.callId, 'calls.reject', rejectErr);
            try {
              await api.terminateCall(token, channel.phoneNumberId ?? '', waCallId);
            } catch (terminateErr) {
              await storeMetaFailure(channel, entry.callId, 'calls.terminate', terminateErr);
            }
          }
        }
      }
      const code = mapped instanceof AppError ? mapped.code : 'META_API_ERROR';
      const reason: CallEndReason =
        code === 'WHATSAPP_CALL_PERMISSION_MISSING'
          ? 'permission_missing'
          : code === 'WHATSAPP_CALLING_RESTRICTED'
            ? 'calling_restricted'
            : 'meta_failed';
      // SAC-T12 (D25): no answer from Meta (timeout / network / 5xx) — the call may still
      // ring the customer. Never redial; remember it so a late event for it is terminated.
      const uncertain = isMetaApiError(err) && err.retryable;
      if (uncertain) {
        await ctx.redis
          .set(uncertainKey(entry.callId), '1', 'EX', UNCERTAIN_TTL_SEC)
          .catch(() => undefined);
        await CallModel.updateOne(
          { _id: callId },
          {
            $push: {
              'whatsapp.timeline': { event: 'connect_uncertain', at: new Date(clock.now()) },
            },
          },
        ).catch(() => undefined);
      }
      await billing.release('connect_failed');
      if (input.mode === 'human')
        await deps.bus.releaseAgent(entry.accountId, actor.userId.toString(), entry.callId);
      await CallModel.updateOne(
        { _id: callId },
        {
          $set: {
            status: 'failed',
            endReason: reason,
            'timestamps.endedAt': new Date(clock.now()),
            'billing.whatsapp.status': 'released',
            error: {
              code,
              meta: {
                op: diagnostic.op,
                metaCode: diagnostic.metaCode,
                metaSubcode: diagnostic.metaSubcode,
                type: diagnostic.type,
                message: diagnostic.message,
                fbtraceId: diagnostic.fbtraceId,
                at: new Date(clock.now()),
              },
            },
          },
          $push: { 'whatsapp.timeline': { event: 'connect_failed', at: new Date(clock.now()) } },
        },
      );
      await deps.registry.unregister(entry.callId, entry.accountId).catch(() => undefined);
      await peer.close();
      forget(entry);
      notifyAccount(entry.accountId, 'call.ended', {
        callId: entry.callId,
        provider: PROVIDER,
        status: 'failed',
        endReason: reason,
        durationSec: 0,
        disposition: null,
        costMicros: 0,
        error: {
          code,
          metaCode: diagnostic.metaCode,
          message: diagnostic.message,
          op: diagnostic.op,
          type: diagnostic.type,
        },
      });
      await publishCallCompleted(entry.callId);
      throw mapped;
    }
    entry.waCallId = waCallId;
    byWaCall.set(waCallId, entry);
    await deps.bus.own(waCallId, ownerHandler(entry));
    await CallModel.updateOne(
      { _id: callId },
      {
        $set: { 'whatsapp.waCallId': waCallId },
        $push: { 'whatsapp.timeline': { event: 'dialed', at: new Date(clock.now()) } },
      },
    );
    await session.start();
    await replayEarly(entry, waCallId);
    notifyAccount(entry.accountId, 'call.created', { callId: entry.callId, isTest: false });
    await recordAudit({
      accountId: actor.accountId,
      actor: {
        type: actor.type,
        id: actor.id ?? actor.userId,
        impersonatorId: actor.impersonatorId ?? null,
      },
      action: 'call.whatsapp_started',
      target: { type: 'call', id: entry.callId },
      meta: {
        channelId: channel._id.toString(),
        direction: 'BUSINESS_INITIATED',
        mode: input.mode,
      },
      ip: actor.ip ?? null,
    });
    const ticket =
      input.mode === 'human'
        ? await issueMediaTicket(
            { userId: actor.userId.toString(), accountId: entry.accountId, callId: entry.callId },
            deps.tickets,
          )
        : null;
    return { callId: entry.callId, ...(ticket ?? {}) };
  };

  /* ── inbound calls and team handoff ── */

  const targetsFor = async (call: LiveCall): Promise<string[]> => {
    const accountId = new Types.ObjectId(call.accountId);
    const eligible = await usersWithPermission(accountId, 'calls.answer');
    const available = await UserModel.find({
      accountId,
      status: 'active',
      callAvailability: 'available',
    })
      .select({ _id: 1 })
      .lean<{ _id: Types.ObjectId }[]>();
    const busy = await CallModel.find({
      accountId,
      status: { $in: ['queued', 'ringing', 'in_progress'] },
      agentUserId: { $ne: null },
    })
      .select({ agentUserId: 1 })
      .lean<CallDoc[]>();
    const occupied = new Set(busy.map((c) => c.agentUserId?.toString()));
    return selectRingTargets({
      eligible: eligible.map((u) => u.userId.toString()),
      available: available.map((u) => u._id.toString()).filter((id) => !occupied.has(id)),
      online: await (deps.onlineUsers?.(call.accountId) ?? onlineUsers(ctx.redis, call.accountId)),
      ringUserIds:
        (call.channel.calling ?? defaultCalling()).inbound.ringUserIds?.map(String) ?? null,
    });
  };

  const finishRing = (call: LiveCall, connected: boolean, reason: string): void => {
    const ring = call.ring;
    if (!ring) return;
    call.ring = null;
    clock.clearTimeout(ring.timer);
    for (const userId of ring.targets)
      notifyUser(call.accountId, userId, 'whatsapp.call.ended_ringing', {
        callId: call.callId,
        reason,
      });
    ring.resolve(connected);
  };

  const rejectInbound = async (call: LiveCall, reason: CallEndReason): Promise<void> => {
    if (call.session?.ended && call.terminated) return;
    call.leg.endedByMeta();
    await call.session?.end(reason).catch(() => undefined);
    if (!call.waCallId || call.terminated) return;
    try {
      const { token, api } = await callApi(call.channel._id);
      await api.rejectCall(token, call.channel.phoneNumberId ?? '', call.waCallId);
      return;
    } catch (rejectErr) {
      await storeMetaFailure(call.channel, call.callId, 'calls.reject', rejectErr);
    }
    try {
      const { token, api } = await callApi(call.channel._id);
      await api.terminateCall(token, call.channel.phoneNumberId ?? '', call.waCallId);
    } catch (terminateErr) {
      await storeMetaFailure(call.channel, call.callId, 'calls.terminate', terminateErr);
    }
  };

  const ringTeam = async (
    call: LiveCall,
    transfer: boolean,
    only?: string,
    ready?: (ok: boolean) => void,
  ): Promise<boolean> => {
    if (call.session?.ended || call.terminated || call.ring) {
      ready?.(false);
      return false;
    }
    const targets = (await targetsFor(call)).filter((id) => !only || id === only);
    if (!targets.length) {
      ready?.(false);
      return false;
    }
    const sec = Math.min(
      (call.channel.calling ?? defaultCalling()).inbound.ringTimeoutSec,
      WHATSAPP_CALL_LIMITS.uicRingTimeoutSec,
    );
    const until = clock.now() + sec * 1000;
    let resolve!: (ok: boolean) => void;
    const result = new Promise<boolean>((r) => {
      resolve = r;
    });
    call.ring = {
      id: `${call.callId}-${String(clock.now())}`,
      targets,
      until,
      winner: null,
      transfer,
      resolve,
      timer: clock.setTimeout(() => finishRing(call, false, 'timeout'), sec * 1000),
    };
    await CallModel.updateOne(
      { _id: call.callId },
      { $set: { 'whatsapp.ringUserIds': targets.map((id) => new Types.ObjectId(id)) } },
    );
    for (const userId of targets)
      notifyRing(call.accountId, userId, 'whatsapp.call.incoming', {
        callId: call.callId,
        conversationId: call.conversationId.toString(),
        contactId: call.contactId.toString(),
        channelId: call.channel._id.toString(),
        ringUntil: new Date(until).toISOString(),
      });
    ready?.(true);
    if (transfer) {
      call.leg.clearAudio();
      // The provider's transfer awaits this promise; its failure resumes the AI program.
      void deps.tts
        .get({
          text: 'Kripya line par bane rahein. / Please stay on the line.',
          voice: 'coral',
          language: 'hinglish',
        })
        .then(({ pcm }) => call.leg.play(pcm))
        .catch(() => undefined);
    }
    return result;
  };

  /** The AI program's transfer: ring the team with the hold clip; nobody → back to the AI. */
  const transferToTeam = async (call: LiveCall): Promise<'connected' | 'failed'> => {
    if (await ringTeam(call, true)) return 'connected';
    if (call.programKind === 'agent' && !call.session?.ended && !call.terminated) {
      call.leg.clearAudio();
      await deps.tts
        .get({ text: NO_AGENT_LINE, voice: 'coral', language: 'hinglish' })
        .then(({ pcm }) => call.leg.play(pcm))
        .catch(() => undefined);
    }
    return 'failed';
  };

  const acceptInbound = async (call: LiveCall): Promise<void> => {
    if (
      call.answered ||
      call.session?.ended ||
      call.terminated ||
      !call.answerSdp ||
      !call.waCallId
    )
      return;
    const { token, api } = await callApi(call.channel._id);
    try {
      await api.acceptCall(
        token,
        call.channel.phoneNumberId ?? '',
        call.waCallId,
        call.answerSdp,
        call.callId,
        call.callerWaId,
      );
    } catch (err) {
      await noteProviderError(ctx, call.channel._id, err);
      await rejectInbound(call, 'meta_failed');
      const diagnostic = await storeMetaFailure(call.channel, call.callId, 'calls.accept', err);
      notifyAccount(call.accountId, 'call.ended', {
        callId: call.callId,
        provider: PROVIDER,
        status: 'failed',
        endReason: 'meta_failed',
        durationSec: 0,
        disposition: null,
        costMicros: 0,
        error: {
          code: 'META_API_ERROR',
          metaCode: diagnostic.metaCode,
          message: diagnostic.message,
          op: diagnostic.op,
          type: diagnostic.type,
        },
      });
      return;
    }
    if (call.terminated || call.session?.ended) return;
    call.answered = true;
    call.leg.answered();
    await timeline(call.callId, 'accepted');
  };

  /**
   * CM: every node is full — after a short wait for another node's claim, exactly one node
   * refuses the call at Meta and records it as missed (bell + `whatsapp.call.missed`).
   */
  const refuseBusy = async (
    channel: WhatsAppChannelDoc,
    event: MetaCallEvent,
    value: MetaCallsValue,
  ): Promise<void> => {
    const failures: Awaited<ReturnType<typeof recordMetaCallError>>[] = [];
    await new Promise((resolve) => setTimeout(resolve, BUSY_REFUSAL_WAIT_MS));
    if (await deps.bus.inboundClaimed(event.id)) return;
    if (await ctx.redis.exists(`call:wa:ended:${event.id}`)) return;
    if (!(await deps.bus.claimBusyRefusal(event.id))) return;
    const { token, api } = await callApi(channel._id);
    await api
      .rejectCall(token, channel.phoneNumberId ?? '', event.id)
      .catch(async (err: unknown) => {
        failures.push(
          await recordMetaCallError(ctx, {
            channel,
            op: 'calls.reject',
            err,
            via: callingViaOf(channel),
          }),
        );
        try {
          await api.terminateCall(token, channel.phoneNumberId ?? '', event.id);
        } catch (terminateErr) {
          failures.push(
            await recordMetaCallError(ctx, {
              channel,
              op: 'calls.terminate',
              err: terminateErr,
              via: callingViaOf(channel),
            }),
          );
        }
        deps.logger.warn({ err }, 'whatsapp call: busy refusal failed');
      });
    const phone = event.from?.replace(/\D/g, '') ?? '';
    const contact = phone
      ? await findOrCreateWhatsAppContact({
          accountId: channel.accountId,
          waId: phone,
          profileName: value.contacts?.[0]?.profile?.name,
        })
      : null;
    if (!contact) return;
    const conversation = await upsertConversation({
      key: { accountId: channel.accountId, channelId: channel._id, waId: phone },
      contactId: contact._id,
      source: 'inbound',
    });
    const now = new Date(clock.now());
    const created = await CallModel.create({
      accountId: channel.accountId,
      provider: PROVIDER,
      direction: 'inbound',
      mode: 'human',
      from: contact.phoneE164,
      to: `whatsapp:${channel._id.toString()}`,
      contactId: contact._id,
      source: { kind: null },
      status: 'no_answer',
      endReason: 'line_busy',
      ...(failures.length
        ? {
            error: {
              code: 'META_API_ERROR',
              meta: {
                op: failures.at(-1)!.op,
                metaCode: failures.at(-1)!.metaCode,
                metaSubcode: failures.at(-1)!.metaSubcode,
                type: failures.at(-1)!.type,
                message: failures.at(-1)!.message,
                fbtraceId: failures.at(-1)!.fbtraceId,
                at: failures.at(-1)!.at,
              },
            },
          }
        : {}),
      charged: false,
      timestamps: { queuedAt: now, ringingAt: now, answeredAt: null, endedAt: now },
      whatsapp: {
        channelId: channel._id,
        waCallId: event.id,
        direction: 'USER_INITIATED',
        conversationId: conversation._id,
        ctaPayload: null,
        deeplinkPayload: null,
        timeline: [
          { event: 'busy_refused', at: now },
          ...failures.map((failure) => ({
            event: 'meta_error',
            at: failure.at,
            data: { op: failure.op, metaCode: failure.metaCode },
          })),
        ],
      },
    }).catch((err: unknown) => {
      // the same call id twice (a retried webhook): already recorded
      if (isDuplicateKeyError(err)) return null;
      throw err;
    });
    if (!created) return;
    const userIds = (await usersWithPermission(channel.accountId, 'calls.answer')).map(
      (u) => u.userId,
    );
    if (userIds.length)
      await notify({
        accountId: channel.accountId,
        userIds,
        type: 'call.whatsapp_missed',
        title: 'Missed WhatsApp call',
        body: 'A customer called while every line was busy.',
        link: `/inbox/${conversation._id.toString()}`,
      });
    await publishCallCompleted(created._id.toString());
  };

  const startInbound = async (
    channel: WhatsAppChannelDoc,
    event: MetaCallEvent,
    value: MetaCallsValue,
  ): Promise<void> => {
    if (!event.session || event.session.sdp_type !== 'offer') return;
    if (capacity().active >= capacity().max) {
      void refuseBusy(channel, event, value).catch((err: unknown) =>
        deps.logger.error({ err }, 'whatsapp call: busy refusal failed'),
      );
      return;
    }
    if (await ctx.redis.exists(`call:wa:ended:${event.id}`)) return;
    if (!(await deps.bus.claimInbound(event.id))) return;
    const calling = channel.calling ?? defaultCalling();
    const phone = event.from?.replace(/\D/g, '') ?? '';
    const bsuid = event.from_user_id ?? null;
    let contact = phone
      ? await findOrCreateWhatsAppContact({
          accountId: channel.accountId,
          waId: phone,
          profileName: value.contacts?.[0]?.profile?.name,
        })
      : null;
    if (!contact && bsuid)
      contact = await ContactModel.findOne({
        accountId: channel.accountId,
        'whatsapp.bsuid': stringEq(bsuid),
        deletedAt: null,
      }).lean<ContactDoc>();
    if (!contact) {
      // An unidentified offer must never create a fabricated phone number.
      const { token, api } = await callApi(channel._id);
      try {
        await api.rejectCall(token, channel.phoneNumberId ?? '', event.id);
      } catch (err) {
        await recordMetaCallError(ctx, {
          channel,
          op: 'calls.reject',
          err,
          via: callingViaOf(channel),
        });
        try {
          await api.terminateCall(token, channel.phoneNumberId ?? '', event.id);
        } catch (terminateErr) {
          await recordMetaCallError(ctx, {
            channel,
            op: 'calls.terminate',
            err: terminateErr,
            via: callingViaOf(channel),
          });
        }
      }
      return;
    }
    if (bsuid)
      await ContactModel.updateOne({ _id: contact._id }, { $set: { 'whatsapp.bsuid': bsuid } });
    const identity =
      phone || bsuid || contact.whatsapp?.waId || contact.phoneE164.replace(/\D/g, '');
    const conversation = await upsertConversation({
      key: { accountId: channel.accountId, channelId: channel._id, waId: identity },
      contactId: contact._id,
      source: 'inbound',
    });
    const settings = await callingSettings(channel.accountId);
    const route = calling.inbound.route;
    // CM: team_then_ai rings the team first; the AI answers only when nobody does
    const mode = route === 'team' || route === 'team_then_ai' ? 'human' : 'ai';
    const aiFallback = route === 'team_then_ai' && calling.inbound.aiProgram !== null;
    const quote = await quoteCall({
      accountId: channel.accountId,
      phoneE164: contact.phoneE164,
      payer: channel.metaPayer,
      at: new Date(clock.now()),
    });
    const created = await CallModel.create({
      accountId: channel.accountId,
      provider: PROVIDER,
      direction: 'inbound',
      mode,
      from: contact.phoneE164,
      to: `whatsapp:${channel._id.toString()}`,
      contactId: contact._id,
      source: sourceOf(
        mode,
        calling.inbound.aiProgram
          ? { kind: calling.inbound.aiProgram.kind, id: calling.inbound.aiProgram.id.toString() }
          : null,
      ),
      timestamps: { queuedAt: new Date(clock.now()) },
      whatsapp: {
        channelId: channel._id,
        waCallId: event.id,
        direction: 'USER_INITIATED',
        conversationId: conversation._id,
        ctaPayload: event.cta_payload ?? null,
        deeplinkPayload: event.deeplink_payload ?? null,
        timeline: [{ event: 'connect', at: new Date(clock.now()) }],
      },
      billing: {
        whatsapp: {
          payer: channel.metaPayer,
          market: quote.market,
          perMinuteMicros: quote.perMinuteMicros,
          status: 'free',
        },
      },
    });
    const doc: CallDoc = created.toObject({ transform: false });
    const billing = new WhatsAppCallBilling({
      accountId: channel.accountId.toString(),
      callId: doc._id.toString(),
      quote,
      charged: false,
      // team_then_ai holds AI money too (charged only for the AI's seconds if it answers)
      withAi: mode === 'ai' || aiFallback,
      conversationId: conversation._id.toString(),
    });
    const peer = new WhatsAppPeer(peerOptions());
    const call: LiveCall = {
      direction: 'in',
      callId: doc._id.toString(),
      accountId: channel.accountId.toString(),
      waCallId: event.id,
      callerWaId: phone || bsuid,
      channel,
      contactId: contact._id,
      conversationId: conversation._id,
      mode,
      programKind: mode === 'ai' ? (calling.inbound.aiProgram?.kind ?? null) : null,
      peer,
      leg: new WhatsAppCallLeg({
        peer,
        clock,
        waitForAnswer: true,
        signaling: {
          terminate: async () => {
            try {
              const { token, api } = await callApi(channel._id);
              await api.terminateCall(token, channel.phoneNumberId ?? '', event.id);
            } catch (err) {
              await storeMetaFailure(channel, call.callId, 'calls.terminate', err);
              throw err;
            }
          },
          transfer: () => transferToTeam(call),
        },
      }),
      session: null,
      billing,
      bridge: mode === 'human' ? new BridgeScript() : null,
      agentUserId: null,
      answerApplied: true,
      answered: false,
      appliedEvents: new Set(),
      metaDuration: null,
      summary: null,
      settleTimer: null,
      answerSdp: null,
      terminated: false,
      handoff: null,
      ring: null,
    };
    live.set(call.callId, call);
    byWaCall.set(event.id, call);
    await deps.bus.ownCall(call.callId);
    await deps.bus.own(event.id, ownerHandler(call));
    await deps.registry.register(
      call.callId,
      call.accountId,
      clock.now(),
      WHATSAPP_CALL_LIMITS.uicRingTimeoutSec + CALL_LIMITS.readyTimeoutSec,
    );
    const account = await AccountModel.findById(channel.accountId)
      .select({ status: 1 })
      .lean<{ status: string }>();
    let refusal: CallEndReason | null =
      account?.status !== 'active' ||
      calling.status !== 'enabled' ||
      activeRestrictions(calling, 'user', new Date(clock.now())).length
        ? 'calling_restricted'
        : !withinCallHours(calling.callHours, new Date(clock.now()))
          ? 'outside_call_hours'
          : null;
    let teamThenAi: TeamThenAiScript | null = null;
    let aiUnavailable = false;
    let choice: ScriptChoice = {
      script: call.bridge ?? new BridgeScript(),
      voice: 'coral',
      language: 'hinglish',
    };
    try {
      if (!refusal) {
        try {
          await billing.hold();
          if (mode === 'ai') {
            choice = await deps.scriptFor(doc);
            call.handoff = new HandoffScript(choice.script);
            choice = { ...choice, script: call.handoff };
          }
        } catch (err) {
          // SAC D15: the AI can't take it (wallet, program, engine) — the team is rung instead
          if (mode !== 'ai') throw err;
          deps.logger.warn(
            { callId: call.callId, errCode: err instanceof AppError ? err.code : 'error' },
            'whatsapp call: AI unavailable, ringing the team',
          );
          await billing.release('ai_unavailable').catch(() => undefined);
          call.mode = 'human';
          call.programKind = null;
          call.handoff = null;
          call.bridge = new BridgeScript();
          choice = { script: call.bridge, voice: 'coral', language: 'hinglish' };
          aiUnavailable = true;
          await CallModel.updateOne(
            { _id: call.callId },
            { $set: { mode: 'human', source: sourceOf('human', null) } },
          );
        }
      }
      if (!refusal && aiFallback && calling.inbound.aiProgram && call.bridge) {
        // prepared now: when nobody takes the call, the AI answers at once
        const program = calling.inbound.aiProgram;
        const ai = await deps.scriptFor({
          ...doc,
          source: sourceOf('ai', { kind: program.kind, id: program.id.toString() }),
        });
        teamThenAi = new TeamThenAiScript(call.bridge, ai.script);
        choice = { ...ai, script: teamThenAi };
      }
    } catch (err) {
      refusal =
        err instanceof AppError && err.code === 'WALLET_INSUFFICIENT_BALANCE'
          ? 'wallet_empty'
          : 'engine_error';
    }
    call.session = new CallSession({
      call: doc,
      leg: call.leg,
      clock,
      logger: deps.logger,
      tts: deps.tts,
      storage: deps.storage,
      registry: deps.registry,
      billing,
      script: choice.script,
      recordingDir: deps.recordingDir,
      recording: { enabled: settings.recordCalls, notice: settings.recordingNotice },
      voice: choice.voice,
      language: choice.language,
      maxDurationSec: Math.min(
        settings.maxCallMinutes * 60,
        choice.maxDurationSec ?? CALL_LIMITS.maxCallSecHard,
      ),
      // team_then_ai: the AI may still answer after the ring ends
      answerTimeout: {
        sec: calling.inbound.ringTimeoutSec + (teamThenAi ? CALL_LIMITS.readyTimeoutSec : 0),
        reason: 'no_agent_available',
      },
      onEnded: (summary) => {
        call.endTask = onEnded(call, summary).catch((err: unknown) => {
          deps.logger.error(
            { errName: (err as Error).name, callId: call.callId },
            'whatsapp call: completion failed',
          );
        });
      },
    });
    await call.session.start();
    notifyAccount(call.accountId, 'call.created', { callId: call.callId, isTest: false });
    try {
      if (refusal || call.terminated || (await ctx.redis.exists(`call:wa:ended:${event.id}`))) {
        await rejectInbound(call, refusal ?? 'customer_hangup');
        return;
      }
      const rawAnswer = await peer.answer(event.session.sdp);
      call.answerSdp = WHATSAPP_CALL_LIMITS.metaSdpStrict
        ? forMeta(rawAnswer, 'answer', { publicIp: ctx.env.WA_MEDIA_PUBLIC_IP ?? null })
        : rawAnswer;
      if (WHATSAPP_CALL_LIMITS.metaSdpStrict) {
        await timeline(call.callId, 'sdp_shape', {
          before: describeSdp(rawAnswer),
          after: describeSdp(call.answerSdp),
          kind: 'answer',
          iceGatheringTimedOut: peer.iceGatheringTimedOut,
        });
      }
      const { token, api } = await callApi(channel._id);
      if (call.terminated || call.session.ended) return;
      try {
        await api.preAcceptCall(
          token,
          channel.phoneNumberId ?? '',
          event.id,
          call.answerSdp,
          call.callerWaId,
        );
      } catch (err) {
        await noteProviderError(ctx, channel._id, err);
        await storeMetaFailure(channel, call.callId, 'calls.pre_accept', err);
        if (WHATSAPP_CALL_LIMITS.preAcceptRequired) {
          await rejectInbound(call, 'meta_failed');
          return;
        }
      }
      if (call.terminated || call.session.ended) return;
      if (mode === 'ai' && !aiUnavailable) await acceptInbound(call);
      else
        void ringTeam(call, false)
          .then(async (connected) => {
            if (connected) return;
            if (!teamThenAi || call.terminated || call.session?.ended) {
              await rejectInbound(call, 'no_agent_available');
              return;
            }
            // nobody in the team took it: the AI program answers (not a missed call)
            teamThenAi.useAi();
            const program = calling.inbound.aiProgram;
            call.mode = 'ai';
            call.programKind = program?.kind ?? null;
            await CallModel.updateOne(
              { _id: call.callId },
              {
                $set: {
                  mode: 'ai',
                  source: sourceOf(
                    'ai',
                    program ? { kind: program.kind, id: program.id.toString() } : null,
                  ),
                },
              },
            );
            await acceptInbound(call);
          })
          .catch(() => rejectInbound(call, 'engine_error'));
    } catch {
      await rejectInbound(call, 'meta_failed');
    }
  };

  const ticketFor = (call: LiveCall, userId: string) =>
    issueMediaTicket({ callId: call.callId, accountId: call.accountId, userId }, deps.tickets);

  const handleCommand = async (command: CallCommand): Promise<unknown> => {
    const call = live.get(command.callId);
    if (call && call.accountId !== command.accountId) throw new NotFoundError('Call not found');
    if (!call)
      throw new AppError(ringAction(command) ? 'WHATSAPP_CALL_NOT_RINGING' : 'CALL_NOT_ACTIVE');
    if (call.session?.ended || call.terminated) throw new AppError('WHATSAPP_CALL_NOT_RINGING');
    if (command.action === 'hold') {
      if (call.agentUserId?.toString() !== command.userId) throw new AppError('AUTH_FORBIDDEN');
      return setHold(new Types.ObjectId(command.accountId), command.callId, command.on === true);
    }
    if (command.action === 'media_ticket') {
      if (call.agentUserId?.toString() !== command.userId) throw new AppError('AUTH_FORBIDDEN');
      return { callId: call.callId, ...(await ticketFor(call, command.userId)) };
    }
    if (command.action === 'transfer') {
      if (call.mode !== 'ai' || !call.handoff || call.ring)
        throw new AppError('CONFLICT_INVALID_STATE');
      const target = command.targetUserId ?? command.userId;
      const ready = await new Promise<boolean>((resolve) => {
        void ringTeam(call, true, target, resolve).catch(() => resolve(false));
      });
      if (!ready) throw new AppError('CALL_AGENT_UNAVAILABLE');
      return { callId: call.callId, ringing: true };
    }
    const ring = call.ring;
    if (!ring || ring.until <= clock.now()) throw new AppError('WHATSAPP_CALL_NOT_RINGING');
    if (!ring.targets.includes(command.userId)) throw new AppError('AUTH_FORBIDDEN');
    if (command.action === 'decline') {
      if (ring.winner) throw new AppError('WHATSAPP_CALL_TAKEN');
      ring.targets = ring.targets.filter((id) => id !== command.userId);
      if (!ring.targets.length) finishRing(call, false, 'declined');
      return { declined: true };
    }
    const eligible = await targetsFor(call);
    if (!eligible.includes(command.userId)) throw new AppError('CALL_AGENT_UNAVAILABLE');
    if (!(await deps.bus.claimAgent(call.accountId, command.userId, call.callId)))
      throw new AppError('CALL_AGENT_UNAVAILABLE');
    const winner = await deps.bus.claimAnswer(ring.id, command.userId);
    if (winner !== command.userId || ring.winner) {
      if (winner !== command.userId)
        await deps.bus.releaseAgent(call.accountId, command.userId, call.callId);
      throw new AppError('WHATSAPP_CALL_TAKEN');
    }
    if (call.ring !== ring || call.session?.ended || call.terminated || ring.until <= clock.now())
      throw new AppError('WHATSAPP_CALL_NOT_RINGING');
    ring.winner = winner;
    call.agentUserId = new Types.ObjectId(winner);
    call.bridge ??= new BridgeScript();
    await CallModel.updateOne(
      { _id: call.callId },
      {
        $set: {
          agentUserId: call.agentUserId,
          [ring.transfer ? 'whatsapp.transferredTo' : 'whatsapp.answeredBy']: call.agentUserId,
        },
      },
    );
    for (const userId of ring.targets)
      if (userId !== winner)
        notifyUser(call.accountId, userId, 'whatsapp.call.taken', {
          callId: call.callId,
          byUserId: winner,
        });
    return { callId: call.callId, ...(await ticketFor(call, winner)) };
  };
  deps.bus.onCommand(handleCommand);
  const unlistenInbound = deps.bus.onInbound(async (message) => {
    if (message.type !== 'calls_event') return;
    const value = await loadEvent(message.eventId);
    if (!value) return;
    const channel = await inboundChannelFor(value.metadata.phone_number_id);
    if (channel) await onWebhook(channel, value, { eventId: message.eventId });
  });

  /* ── the agent's media socket (via CallManager.attach) ── */

  const attachAgent = async (input: MediaAttachInput, leg: CallLeg): Promise<AttachResult> => {
    const call = live.get(input.callId);
    if (!call?.bridge || !call.session || call.session.ended) {
      return Promise.resolve({ ok: false, code: MEDIA_CLOSE.callEnded, reason: 'call ended' });
    }
    if (call.agentUserId?.toString() !== input.userId || call.accountId !== input.accountId) {
      return Promise.resolve({ ok: false, code: MEDIA_CLOSE.forbidden, reason: 'not your call' });
    }
    if (call.bridge.hasAgent) {
      return Promise.resolve({
        ok: false,
        code: MEDIA_CLOSE.callEnded,
        reason: 'already attached',
      });
    }
    call.bridge.attachAgent(leg);
    if (call.direction === 'in' && !call.answered) await acceptInbound(call);
    const transferring = call.ring?.transfer;
    finishRing(call, true, 'answered');
    if (transferring && call.handoff) {
      call.leg.clearAudio();
      await call.handoff.takeOver(call.bridge);
      call.mode = 'human';
      await CallModel.updateOne({ _id: call.callId }, { $set: { mode: 'human' } });
      await recordAudit({
        accountId: new Types.ObjectId(call.accountId),
        actor: { type: 'user', id: call.agentUserId },
        action: 'call.whatsapp_transferred',
        target: { type: 'call', id: call.callId },
      });
    } else if (call.direction === 'in') {
      await recordAudit({
        accountId: new Types.ObjectId(call.accountId),
        actor: { type: 'user', id: call.agentUserId },
        action: 'call.whatsapp_answered',
        target: { type: 'call', id: call.callId },
      });
    }
    return Promise.resolve({ ok: true });
  };

  const setHold = async (accountId: Types.ObjectId, callId: string, on: boolean) => {
    const call = live.get(callId);
    if (call?.accountId !== accountId.toString() || !call.bridge || call.session?.ended) {
      throw new AppError('CALL_NOT_ACTIVE');
    }
    await call.bridge.setHold(on);
    await timeline(callId, on ? 'hold' : 'unhold');
    return { onHold: call.bridge.onHold };
  };

  /** Shutdown: every live call ends politely (Phase 7 line), then Meta terminate. */
  const shutdown = async () => {
    unlistenInbound();
    await Promise.all(
      [...live.values()].map((c) =>
        c.session && !c.session.ended
          ? c.session.politeEnd(CALL_LINES.technical, 'server_shutdown').catch(() => undefined)
          : Promise.resolve(),
      ),
    );
    const ending = [...live.values()];
    await Promise.all(ending.map((c) => c.endTask ?? Promise.resolve()));
    await Promise.all(
      ending.map(async (c) => {
        if (c.summary && c.answered)
          await settleCharge(
            c,
            c.metaDuration ?? c.summary.durationSec,
            c.metaDuration === null ? 'ours' : 'meta',
          );
        if (c.settleTimer) clearTimeout(c.settleTimer);
      }),
    );
  };

  return {
    startOutbound,
    onCallEnded: (listener: (summary: CallEndedSummary) => Promise<void>) => {
      endedListeners.add(listener);
      return () => endedListeners.delete(listener);
    },
    /**
     * SAC-T6: "Stop live AI calls" of a number — every AI call on it ends politely (wherever it
     * runs). Calls with a person stay. Returns how many were asked to end.
     */
    stopAiCalls: async (accountId: Types.ObjectId, channelId: Types.ObjectId): Promise<number> => {
      const rows = await CallModel.find({
        accountId,
        provider: PROVIDER,
        'whatsapp.channelId': channelId,
        mode: 'ai',
        status: { $in: LIVE_CALL_STATUSES },
      })
        .select({ _id: 1 })
        .lean<{ _id: Types.ObjectId }[]>();
      await Promise.all(rows.map((row) => deps.bus.hangup(row._id.toString(), 'normal')));
      return rows.length;
    },
    hangupCampaign: async (campaignId: string) => {
      const rows = await CallModel.find({ campaignId, _id: { $in: [...live.keys()] } })
        .select({ _id: 1 })
        .lean();
      await Promise.all(
        rows.map(async (row) => {
          await live.get(row._id.toString())?.session?.end('campaign_canceled');
        }),
      );
      return rows.length;
    },
    attachAgent,
    setHold,
    /** Agent actions on the media owner; answer / decline on a call no one owns is not ringing. */
    command: async (command: CallCommand): Promise<unknown> => {
      try {
        return await deps.bus.command(command);
      } catch (err) {
        if (ringAction(command) && err instanceof AppError && err.code === 'CALL_NOT_ACTIVE')
          throw new AppError('WHATSAPP_CALL_NOT_RINGING');
        throw err;
      }
    },
    onWebhook,
    applyEvent,
    shutdown,
    /** Tests / dev: the live call of this process. */
    liveCall: (callId: string) => live.get(callId) ?? null,
    get load() {
      return live.size;
    },
  };
};

export type WhatsAppCallsService = ReturnType<typeof createWhatsAppCalls>;
