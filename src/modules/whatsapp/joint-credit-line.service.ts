import { Types } from 'mongoose';

import { WHATSAPP_JOINT_LIMITS } from '../../config/limits';
import { isMetaApiError, type MetaApiError } from '../../core/meta';
import {
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../db/models/whatsapp-channel.model';
import { AppError, ConflictError, NotFoundError } from '../../shared/errors/app-error';
import { getLogger } from '../../shared/logger';

import { JOINT_FAILED_REASON, JOINT_SUSPENDED_REASON } from './billing-setup';
import { auditChannel, numberName, SYSTEM_ACTOR, transition, type WaActor } from './channel-status';
import { jointConsoleOf, nowOf, type WhatsAppContext } from './context';
import { alertJointKeyInvalid, alertJointShareFailed } from './joint-alerts';
import { releaseJointLock, takeJointLock, type JointLock } from './joint-locks';
import { getJointSolutionSettings, jointConsoleKey } from './joint-solution-config';

const VIA = 'pinnacle_joint' as const;
const MINUTE = 60_000;
/** Channel statuses whose setup a pause stops (`action_needed` + `credit_line_suspended`). */
const PAUSABLE = new Set(['connecting', 'connected', 'restricted', 'action_needed']);

/** One share sweep at a time (a slow console must not let the next tick overlap). */
export const JOINT_SHARE_LOCK = 'wa:joint-share:lock';
/**
 * A sweep takes no new number after `SWEEP_BUDGET_MS`; one number in flight then needs at
 * most a share (15 s timeout) plus its setup resume (a few Meta calls), so the lock's TTL
 * stays above the worst case (50 × 15 s shares alone would be 12.5 min).
 */
const SWEEP_BUDGET_MS = 20 * MINUTE;
const SWEEP_LOCK_MS = 30 * MINUTE;
/** One relay / share per number at a time (the sweep and Share now never race). */
const channelLock = (id: Types.ObjectId | string) => `wa:joint-share:ch:${id.toString()}`;
/** Relay + share (15 s timeouts each) + the setup resume, with room to spare. */
const CHANNEL_LOCK_MS = 10 * MINUTE;

export interface JointCreditLineDeps {
  /** Continues the number's setup from the billing step (Retry setup). */
  resume: (channel: WhatsAppChannelDoc, actor: WaActor) => Promise<unknown>;
}

export interface JointShareSweepResult {
  due: number;
  attached: number;
  failed: number;
  resumed: number;
  stopped: 'key_missing' | 'key_invalid' | 'locked' | null;
}

/**
 * JS: the Pinnacle Joint Solution credit line of Meta-direct numbers after the billing step
 * relayed them — the share job (`whatsapp.joint_share`), and the superadmin's Share now /
 * Pause billing / Resume billing. Pinnacle has no revoke API: a pause stops our platform
 * only (the send gate); outside usage is still charged by the usage job.
 */
export const createJointCreditLineService = (ctx: WhatsAppContext, deps: JointCreditLineDeps) => {
  const log = () => getLogger();

  /** Token locks: only the holder releases (an expired lock taken again stays put). */
  const lock = (key: string, ms: number) => takeJointLock(ctx.redis, key, ms);
  const unlock = (held: JointLock) => releaseJointLock(ctx.redis, held);

  const load = async (channelId: string): Promise<WhatsAppChannelDoc> => {
    if (!Types.ObjectId.isValid(channelId)) throw new NotFoundError('WhatsApp number not found');
    const channel = await WhatsAppChannelModel.findOne({
      _id: new Types.ObjectId(channelId),
      deletedAt: null,
    }).lean<WhatsAppChannelDoc>();
    if (!channel) throw new NotFoundError('WhatsApp number not found');
    return channel;
  };

  const reload = async (channel: WhatsAppChannelDoc) =>
    (await WhatsAppChannelModel.findById(channel._id).lean<WhatsAppChannelDoc>()) ?? channel;

  const requireJoint = (channel: WhatsAppChannelDoc) => {
    if (channel.creditLine.via !== VIA) {
      throw new ConflictError(
        'CONFLICT_INVALID_STATE',
        "This number isn't on the Joint Solution credit line.",
      );
    }
  };

  /** The console key, or `JOINT_SOLUTION_NOT_CONFIGURED`. */
  const requireKey = async (): Promise<{ key: string; currency: string }> => {
    const settings = await getJointSolutionSettings();
    const key = jointConsoleKey(ctx, settings);
    if (!key) throw new AppError('JOINT_SOLUTION_NOT_CONFIGURED');
    return { key, currency: settings.currency };
  };

  const partnerError = async (err: MetaApiError): Promise<AppError> => {
    if (err.tokenInvalid) {
      await alertJointKeyInvalid(ctx);
      return new AppError('JOINT_SOLUTION_KEY_INVALID', undefined, undefined, { cause: err });
    }
    return new AppError(
      'JOINT_SOLUTION_PARTNER_ERROR',
      undefined,
      [{ path: 'partner', message: err.message }],
      { cause: err },
    );
  };

  /** Setup stopped at billing continues (never fails the caller: the next sweep retries). */
  const resume = async (channel: WhatsAppChannelDoc, actor: WaActor): Promise<boolean> => {
    if (channel.status !== 'action_needed') return false;
    try {
      await deps.resume(channel, actor);
      return true;
    } catch (err) {
      log().warn(
        {
          channelId: channel._id.toString(),
          code: (err as { code?: unknown }).code ?? null,
          errName: (err as Error).name,
        },
        'whatsapp joint: resume setup failed',
      );
      return false;
    }
  };

  /** Shared: attached (only from `pending_share`, so a pause meanwhile wins). */
  const markAttached = async (
    channel: WhatsAppChannelDoc,
    actor: WaActor,
    byAdmin: boolean,
  ): Promise<WhatsAppChannelDoc | null> => {
    const now = nowOf(ctx);
    const saved = await WhatsAppChannelModel.findOneAndUpdate(
      { _id: channel._id, 'creditLine.via': VIA, 'creditLine.status': 'pending_share' },
      {
        $set: {
          'creditLine.status': 'attached',
          'creditLine.sharedAt': now,
          'creditLine.at': now,
          'creditLine.error': null,
          paymentMethodOk: null,
        },
      },
      { returnDocument: 'after' },
    ).lean<WhatsAppChannelDoc>();
    if (!saved) {
      // a pause won the race: it stays paused, but Pinnacle did share — record it so Resume
      // goes straight to active and the usage job bills the WABA
      await WhatsAppChannelModel.updateOne(
        {
          _id: channel._id,
          'creditLine.via': VIA,
          'creditLine.status': 'suspended',
          'creditLine.sharedAt': null,
        },
        { $set: { 'creditLine.sharedAt': now } },
      );
      return null;
    }
    await auditChannel(saved, 'whatsapp.credit_line_attached', actor, {
      via: VIA,
      metaPayer: saved.metaPayer,
      ...(byAdmin ? { byAdmin: true } : {}),
    });
    return saved;
  };

  /** A share attempt failed: count it; the last one marks the line failed and rings support. */
  const markShareFailed = async (channel: WhatsAppChannelDoc, why: string) => {
    const attempts = (channel.creditLine.attempts ?? 0) + 1;
    const final = attempts >= WHATSAPP_JOINT_LIMITS.shareAttemptsMax;
    const saved = await WhatsAppChannelModel.findOneAndUpdate(
      { _id: channel._id, 'creditLine.via': VIA, 'creditLine.status': 'pending_share' },
      {
        $set: {
          'creditLine.attempts': attempts,
          'creditLine.error': why.slice(0, 300),
          ...(final ? { 'creditLine.status': 'failed' } : {}),
        },
      },
      { returnDocument: 'after' },
    ).lean<WhatsAppChannelDoc>();
    if (!saved || !final) return;
    if (saved.status === 'action_needed') {
      await transition(ctx, saved, 'action_needed', JOINT_FAILED_REASON, SYSTEM_ACTOR);
    }
    await alertJointShareFailed(numberName(saved), why);
  };

  /** Plan "Job whatsapp.joint_share": due numbers (oldest first), then stuck resumes. */
  const sweep = async (): Promise<JointShareSweepResult> => {
    const result: JointShareSweepResult = {
      due: 0,
      attached: 0,
      failed: 0,
      resumed: 0,
      stopped: null,
    };
    const held = await lock(JOINT_SHARE_LOCK, SWEEP_LOCK_MS);
    if (!held) return { ...result, stopped: 'locked' };
    try {
      return await sweepLocked(result, Date.now() + SWEEP_BUDGET_MS);
    } finally {
      await unlock(held);
    }
  };

  const sweepLocked = async (
    result: JointShareSweepResult,
    deadline: number,
  ): Promise<JointShareSweepResult> => {
    const settings = await getJointSolutionSettings();
    const key = jointConsoleKey(ctx, settings);
    const now = nowOf(ctx);
    const due = await WhatsAppChannelModel.find({
      'creditLine.via': VIA,
      'creditLine.status': 'pending_share',
      'creditLine.relayedAt': {
        $ne: null,
        $lte: new Date(now.getTime() - settings.shareDelayMinutes * MINUTE),
      },
      status: { $ne: 'disconnected' },
      deletedAt: null,
    })
      .sort({ 'creditLine.relayedAt': 1, _id: 1 })
      .limit(WHATSAPP_JOINT_LIMITS.shareBatch)
      .lean<WhatsAppChannelDoc[]>();
    result.due = due.length;
    if (due.length && !key) {
      result.stopped = 'key_missing';
      log().warn({ due: due.length }, 'whatsapp joint: share skipped (no console key)');
    }
    for (const channel of key ? due : []) {
      if (Date.now() > deadline) break; // the rest waits for the next sweep
      if (!channel.businessId) {
        result.failed += 1;
        await markShareFailed(channel, "the WhatsApp account's business id is unknown");
        continue;
      }
      // Share now may hold this number right now: leave it to the next sweep
      const held = await lock(channelLock(channel._id), CHANNEL_LOCK_MS);
      if (!held) continue;
      let saved: WhatsAppChannelDoc | null = null;
      try {
        await jointConsoleOf(ctx).shareCreditLine(key ?? '', {
          businessId: channel.businessId,
          wabaId: channel.wabaId,
          currency: settings.currency,
        });
        saved = await markAttached(channel, SYSTEM_ACTOR, false);
      } catch (err) {
        if (!isMetaApiError(err)) throw err;
        if (err.tokenInvalid) {
          // the key is wrong for every number: stop, ring support once, count nothing
          await alertJointKeyInvalid(ctx);
          result.stopped = 'key_invalid';
          break;
        }
        result.failed += 1;
        await markShareFailed(channel, err.message);
        continue;
      } finally {
        await unlock(held);
      }
      if (!saved) continue;
      result.attached += 1;
      if (await resume(saved, SYSTEM_ACTOR)) result.resumed += 1;
    }
    // shared, but setup didn't continue (a lock, a restart): continue it now
    const stuck = await WhatsAppChannelModel.find({
      'creditLine.via': VIA,
      'creditLine.status': 'attached',
      status: 'action_needed',
      'statusReason.code': 'credit_line_pending',
      deletedAt: null,
    })
      .limit(WHATSAPP_JOINT_LIMITS.shareBatch)
      .lean<WhatsAppChannelDoc[]>();
    for (const channel of stuck) {
      if (Date.now() > deadline) break;
      if (await resume(channel, SYSTEM_ACTOR)) result.resumed += 1;
    }
    if (result.due || result.resumed) log().info({ ...result }, 'whatsapp joint: share sweep');
    return result;
  };

  /** Superadmin Share now: relay (if not yet) + share at once (no delay), then resume setup. */
  const shareNow = async (channelId: string, actor: WaActor): Promise<WhatsAppChannelDoc> => {
    const channel = await load(channelId);
    requireJoint(channel);
    if (channel.status === 'disconnected') {
      throw new ConflictError('CONFLICT_INVALID_STATE', 'This number is disconnected.');
    }
    if (channel.creditLine.status === 'attached') {
      throw new ConflictError('CONFLICT_INVALID_STATE', 'The credit line is already active.');
    }
    if (channel.creditLine.status === 'suspended') {
      throw new ConflictError('CONFLICT_INVALID_STATE', 'Billing is paused — resume it first.');
    }
    const { key, currency } = await requireKey();
    if (!channel.businessId || !channel.phoneNumberId) {
      throw new ConflictError(
        'CONFLICT_INVALID_STATE',
        "The WhatsApp account's business id or phone number id is unknown — Sync the number first.",
      );
    }
    const held = await lock(channelLock(channel._id), CHANNEL_LOCK_MS);
    if (!held) {
      throw new ConflictError(
        'CONFLICT_INVALID_STATE',
        'The credit line of this number is being shared right now — refresh in a minute.',
      );
    }
    try {
      return await shareLocked(channel, key, currency, actor);
    } finally {
      await unlock(held);
    }
  };

  const shareLocked = async (
    first: WhatsAppChannelDoc,
    key: string,
    currency: string,
    actor: WaActor,
  ): Promise<WhatsAppChannelDoc> => {
    // re-read under the lock (the sweep may have shared it a moment ago)
    let channel = await reload(first);
    if (channel.creditLine.status === 'attached') {
      throw new ConflictError('CONFLICT_INVALID_STATE', 'The credit line is already active.');
    }
    if (channel.creditLine.status === 'suspended') {
      throw new ConflictError('CONFLICT_INVALID_STATE', 'Billing is paused — resume it first.');
    }
    const partner = jointConsoleOf(ctx);
    if (!channel.creditLine.relayedAt) {
      try {
        await partner.relayEmbeddedDetails(key, {
          wabaId: channel.wabaId,
          phoneNumberId: channel.phoneNumberId ?? '',
          businessId: channel.businessId ?? '',
        });
      } catch (err) {
        if (!isMetaApiError(err)) throw err;
        await WhatsAppChannelModel.updateOne(
          { _id: channel._id },
          {
            $set: { 'creditLine.status': 'failed', 'creditLine.error': err.message.slice(0, 300) },
          },
        );
        throw await partnerError(err);
      }
      channel =
        (await WhatsAppChannelModel.findOneAndUpdate(
          { _id: channel._id },
          {
            $set: {
              'creditLine.status': 'pending_share',
              'creditLine.relayedAt': nowOf(ctx),
              'creditLine.error': null,
              'creditLine.attempts': 0,
            },
          },
          { returnDocument: 'after' },
        ).lean<WhatsAppChannelDoc>()) ?? channel;
    } else if (channel.creditLine.status !== 'pending_share') {
      // a final failure: Share now starts the attempts again
      channel =
        (await WhatsAppChannelModel.findOneAndUpdate(
          { _id: channel._id },
          { $set: { 'creditLine.status': 'pending_share', 'creditLine.attempts': 0 } },
          { returnDocument: 'after' },
        ).lean<WhatsAppChannelDoc>()) ?? channel;
    }
    try {
      await partner.shareCreditLine(key, {
        businessId: channel.businessId ?? '',
        wabaId: channel.wabaId,
        currency,
      });
    } catch (err) {
      if (!isMetaApiError(err)) throw err;
      if (!err.tokenInvalid) {
        await WhatsAppChannelModel.updateOne(
          { _id: channel._id, 'creditLine.status': 'pending_share' },
          {
            $set: { 'creditLine.error': err.message.slice(0, 300) },
            $inc: { 'creditLine.attempts': 1 },
          },
        );
      }
      throw await partnerError(err);
    }
    const saved = await markAttached(channel, actor, true);
    if (!saved) {
      throw new ConflictError(
        'CONFLICT_INVALID_STATE',
        'This number changed while the credit line was being shared — refresh it.',
      );
    }
    await resume(saved, actor);
    return reload(saved);
  };

  /** Superadmin Pause billing: sends on our platform stop (the line stays at Meta). */
  const disable = async (
    channelId: string,
    reasonText: string,
    actor: WaActor,
  ): Promise<WhatsAppChannelDoc> => {
    const channel = await load(channelId);
    requireJoint(channel);
    if (channel.creditLine.status === 'suspended') {
      throw new ConflictError(
        'CONFLICT_INVALID_STATE',
        'Billing for this number is already paused.',
      );
    }
    const now = nowOf(ctx);
    const fields = {
      'creditLine.status': 'suspended',
      'creditLine.suspendedAt': now,
      'creditLine.suspendedBy': actor.id,
      'creditLine.suspendReason': reasonText.slice(0, WHATSAPP_JOINT_LIMITS.suspendReasonMax),
    };
    const saved = PAUSABLE.has(channel.status)
      ? await transition(ctx, channel, 'action_needed', JOINT_SUSPENDED_REASON, actor, fields)
      : ((await WhatsAppChannelModel.findOneAndUpdate(
          { _id: channel._id },
          { $set: fields },
          { returnDocument: 'after' },
        ).lean<WhatsAppChannelDoc>()) ?? channel);
    await auditChannel(saved, 'whatsapp.credit_line_suspended', actor, {
      byAdmin: true,
      via: VIA,
      reason: reasonText,
      from: channel.creditLine.status,
    });
    return saved;
  };

  /** Superadmin Resume billing: shared before → active again; else back to waiting. */
  const enable = async (channelId: string, actor: WaActor): Promise<WhatsAppChannelDoc> => {
    const channel = await load(channelId);
    requireJoint(channel);
    if (channel.creditLine.status !== 'suspended') {
      throw new ConflictError('CONFLICT_INVALID_STATE', 'Billing for this number is not paused.');
    }
    const to = channel.creditLine.sharedAt ? 'attached' : 'pending_share';
    const saved =
      (await WhatsAppChannelModel.findOneAndUpdate(
        { _id: channel._id, 'creditLine.status': 'suspended' },
        {
          $set: {
            'creditLine.status': to,
            'creditLine.suspendedAt': null,
            'creditLine.suspendedBy': null,
            'creditLine.suspendReason': null,
            'creditLine.error': null,
            'creditLine.attempts': 0,
          },
        },
        { returnDocument: 'after' },
      ).lean<WhatsAppChannelDoc>()) ?? channel;
    await auditChannel(saved, 'whatsapp.credit_line_resumed', actor, {
      byAdmin: true,
      via: VIA,
      to,
    });
    // attached → registration and the rest of setup; pending → waits for the share job
    await resume(saved, actor);
    return reload(saved);
  };

  return { sweep, shareNow, disable, enable };
};

export type JointCreditLineService = ReturnType<typeof createJointCreditLineService>;
