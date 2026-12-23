import type { Types } from 'mongoose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  createFakePinnacleConsoleClient,
  fakeConsoleFailure,
  type FakePinnacleConsoleClient,
} from '../../src/core/meta';
import { AccountModel } from '../../src/db/models/account.model';
import { AuditLogModel } from '../../src/db/models/audit-log.model';
import type { ConversationDoc } from '../../src/db/models/conversation.model';
import { NotificationModel } from '../../src/db/models/notification.model';
import {
  DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS,
  PlatformSettingsModel,
} from '../../src/db/models/platform-settings.model';
import {
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../src/db/models/whatsapp-channel.model';
import { assertCanSend } from '../../src/modules/inbox/outbound.service';
import { sealSecret } from '../../src/modules/whatsapp/context';
import {
  assertCreditLineActive,
  creditLineInactive,
} from '../../src/modules/whatsapp/credit-line-gate';
import { JOINT_KEY_ALERT } from '../../src/modules/whatsapp/joint-alerts';
import { JOINT_SHARE_LOCK } from '../../src/modules/whatsapp/joint-credit-line.service';
import { saveJointSolutionSettings } from '../../src/modules/whatsapp/joint-solution-config';
import { checkDial } from '../../src/modules/whatsapp-calling/dial-guard';
import type { AppError } from '../../src/shared/errors/app-error';
import { createTestAccount, type TestAccount } from '../helpers/auth';
import { useTestDb } from '../helpers/db';
import { useCapturedEmail } from '../helpers/email';
import {
  codeFor,
  fakeSignup,
  idsFor,
  insertChannel,
  userActor,
  useWhatsAppWorld,
} from '../helpers/whatsapp';

useTestDb();
useCapturedEmail();
const w = useWhatsAppWorld();

const KEY = 'js_test_console_key_9876';
let fakeConsole: FakePinnacleConsoleClient;
let acc: TestAccount;
let ownerId: Types.ObjectId;

beforeAll(async () => {
  fakeConsole = createFakePinnacleConsoleClient();
  w.ctx.jointConsole = fakeConsole;
  const platform = await createTestAccount({
    isPlatform: true,
    slug: `platform-js-${String(Date.now())}`,
    name: 'Platform',
  });
  await platform.addUser('owner', { platformRole: 'superadmin' });
});
beforeEach(async () => {
  fakeConsole.reset();
  await w.redis.del(JOINT_KEY_ALERT);
  // only this file's keys: joint-usage.test.ts runs in parallel on the same Redis
  const alerts = [
    ...(await w.redis.keys('wa:joint-share:*')),
    ...(await w.redis.keys('wa:joint:alert:*')).filter(
      (k) => !k.startsWith('wa:joint:alert:usage-'),
    ),
  ];
  if (alerts.length) await w.redis.del(...alerts);
  await NotificationModel.deleteMany({ type: 'whatsapp.joint_credit_line_failed' });
  await PlatformSettingsModel.deleteOne({ key: 'whatsappJointSolution' });
  acc = await createTestAccount();
  ownerId = (await acc.addUser('owner')).user._id;
});

const jointOn = (key = KEY, over: Record<string, unknown> = {}) =>
  saveJointSolutionSettings(
    {
      ...DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS,
      enabled: true,
      consoleApiKeySealed: sealSecret(w.ctx, key),
      ...over,
    },
    null,
  );

const connect = (signup = fakeSignup()) =>
  w.svc.connect({
    accountId: acc.account._id,
    actor: userActor(ownerId),
    mode: signup.mode,
    code: codeFor(signup),
    sessionInfo: { wabaId: idsFor(signup).wabaId, phoneNumberId: idsFor(signup).phoneNumberId },
  });
const row = (id: string | Types.ObjectId) =>
  WhatsAppChannelModel.findById(id).lean<WhatsAppChannelDoc>();
/** Moves the relay back in time so the share job's delay has passed. */
const relayedMinutesAgo = (id: string, minutes: number) =>
  WhatsAppChannelModel.updateOne(
    { _id: id },
    { $set: { 'creditLine.relayedAt': new Date(Date.now() - minutes * 60_000) } },
  );
const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as AppError,
  );
const platformBells = () =>
  NotificationModel.countDocuments({ type: 'whatsapp.joint_credit_line_failed' });

describe('billing step — joint path (JS)', () => {
  it('JS on: relay to Pinnacle → action needed (credit_line_pending), nothing attached at Meta', async () => {
    await jointOn();
    const signup = fakeSignup();
    const ids = idsFor(signup);
    const result = await connect(signup);
    expect(result.outcome).toBe('action_needed');
    expect(result.channel).toMatchObject({
      statusReason: { code: 'credit_line_pending', step: 'billing' },
      billing: { metaPayer: 'platform', creditLine: { status: 'pending_share' } },
    });
    const ch = (await row(result.channel.id))!;
    expect(ch.creditLine).toMatchObject({
      via: 'pinnacle_joint',
      status: 'pending_share',
      allocationConfigId: null,
      attempts: 0,
    });
    expect(ch.creditLine.relayedAt).toBeInstanceOf(Date);
    expect(fakeConsole.calls).toEqual([
      {
        op: 'relay',
        input: { wabaId: ids.wabaId, phoneNumberId: ids.phoneNumberId, businessId: ids.businessId },
      },
    ]);
    // a retry while waiting relays nothing again
    await w.svc.retrySetup(acc.account._id, result.channel.id, userActor(ownerId));
    expect(fakeConsole.calls).toHaveLength(1);
  });

  it('JS off (default): the BSP credit line path is unchanged', async () => {
    const result = await connect();
    expect(result.outcome).toBe('connected');
    const ch = (await row(result.channel.id))!;
    expect(ch.creditLine.status).toBe('attached');
    // the BSP attach stamps the row: it never moves to the joint path later
    expect(ch.creditLine.via).toBe('platform_meta');
    expect(fakeConsole.calls).toHaveLength(0);
  });

  it('JS on but no key: BSP path; attached and customer-pays rows are untouched once it is on', async () => {
    await saveJointSolutionSettings(
      { ...DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS, enabled: false, consoleApiKeySealed: null },
      null,
    );
    const bsp = await connect();
    expect(bsp.outcome).toBe('connected');
    await jointOn();
    // an attached (BSP) number back at the billing step: the attach is skipped, no relay
    await WhatsAppChannelModel.updateOne(
      { _id: bsp.channel.id },
      {
        $set: {
          status: 'action_needed',
          statusReason: { code: 'register_failed', message: 'x', step: 'billing' },
        },
      },
    );
    const retried = await w.svc.retrySetup(acc.account._id, bsp.channel.id, userActor(ownerId));
    expect(retried.outcome).toBe('connected');
    const kept = (await row(bsp.channel.id))?.creditLine;
    expect(kept?.status).toBe('attached');
    expect(kept?.via).toBe('platform_meta');
    await AccountModel.updateOne(
      { _id: acc.account._id },
      { $set: { 'whatsapp.metaPayer': 'customer' } },
    );
    const customer = await connect();
    expect(customer.outcome).toBe('connected');
    expect((await row(customer.channel.id))?.creditLine).toMatchObject({ status: 'not_needed' });
    expect(fakeConsole.calls).toHaveLength(0);
  });

  it('relay refused → failed (partner words for superadmins only); support is told; a bad key rings once', async () => {
    await jointOn();
    fakeConsole.failNext('relay', fakeConsoleFailure('WABA not eligible'));
    const failed = await connect();
    expect(failed.outcome).toBe('action_needed');
    // owners never see Pinnacle's name or words
    expect(failed.channel.statusReason).toEqual({
      code: 'credit_line_failed',
      message: "WhatsApp billing for this number couldn't be activated. Support has been told.",
      step: 'billing',
    });
    expect(JSON.stringify(failed.channel)).not.toMatch(/pinnacle|not eligible/i);
    expect(await platformBells()).toBe(1);
    expect((await row(failed.channel.id))?.creditLine).toMatchObject({
      via: 'pinnacle_joint',
      status: 'failed',
      error: 'WABA not eligible',
    });
    await jointOn('js_bad_console_key_1');
    const bad = await connect();
    expect(bad.channel.statusReason?.code).toBe('credit_line_failed');
    // the number keeps its token: never "needs reconnect" for a console key problem
    expect(bad.channel.status).toBe('action_needed');
    await connect();
    expect(await platformBells()).toBe(2);
  });

  it('no console key for a new number: not configured (generic words), support told', async () => {
    await jointOn();
    const { channel } = await connect();
    await WhatsAppChannelModel.updateOne(
      { _id: channel.id },
      { $set: { 'creditLine.relayedAt': null, 'creditLine.status': 'failed' } },
    );
    await saveJointSolutionSettings(
      { ...DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS, enabled: false, consoleApiKeySealed: null },
      null,
    );
    const retried = await w.svc.retrySetup(acc.account._id, channel.id, userActor(ownerId));
    expect(retried.channel.statusReason).toMatchObject({
      code: 'credit_line_not_configured',
      message: "WhatsApp billing for this number couldn't be activated. Support has been told.",
    });
    expect(await platformBells()).toBe(1);
  });

  it('a suspended / failed joint row stays joint (never not_needed) when the account switches to customer pays', async () => {
    await jointOn();
    const { channel } = await connect();
    const admin = { ...userActor(), platform: true };
    await w.svc.jointDisable(channel.id, 'Unpaid', admin);
    await AccountModel.updateOne(
      { _id: acc.account._id },
      { $set: { 'whatsapp.metaPayer': 'customer' } },
    );
    await w.svc.retrySetup(acc.account._id, channel.id, userActor(ownerId));
    const ch = (await row(channel.id))!;
    expect(ch.metaPayer).toBe('platform');
    expect(ch.creditLine).toMatchObject({ via: 'pinnacle_joint', status: 'suspended' });
    expect(ch.statusReason?.code).toBe('credit_line_suspended');
    await WhatsAppChannelModel.updateOne(
      { _id: channel.id },
      { $set: { 'creditLine.status': 'failed', metaPayer: 'customer' } },
    );
    await w.svc.retrySetup(acc.account._id, channel.id, userActor(ownerId));
    const failed = (await row(channel.id))!;
    expect(failed.metaPayer).toBe('platform');
    expect(failed.creditLine).toMatchObject({ via: 'pinnacle_joint', status: 'failed' });
    expect(failed.statusReason?.code).toBe('credit_line_failed');
  });

  it('a stamped existing row (platform_meta) keeps the BSP attach and admin confirm with JS on', async () => {
    const { channel } = await connect();
    await jointOn();
    await WhatsAppChannelModel.updateOne(
      { _id: channel.id },
      {
        $set: {
          status: 'action_needed',
          statusReason: { code: 'credit_line_failed', message: 'x', step: 'billing' },
          'creditLine.status': 'failed',
          'creditLine.via': 'platform_meta',
          // admin confirm is for Meta numbers (the fake world connects `fake` ones)
          provider: 'meta',
        },
      },
    );
    const admin = { ...userActor(), platform: true };
    await w.svc.confirmCreditLine(channel.id, true, admin);
    expect((await row(channel.id))?.creditLine).toMatchObject({
      status: 'attached',
      via: 'platform_meta',
    });
    // and Retry setup on a failed stamped row tries the BSP attach again, never Pinnacle
    await WhatsAppChannelModel.updateOne(
      { _id: channel.id },
      {
        $set: {
          status: 'action_needed',
          statusReason: { code: 'credit_line_failed', message: 'x', step: 'billing' },
          'creditLine.status': 'failed',
          provider: 'fake',
        },
      },
    );
    const retried = await w.svc.retrySetup(acc.account._id, channel.id, userActor(ownerId));
    expect(retried.outcome).toBe('connected');
    expect((await row(channel.id))?.creditLine).toMatchObject({
      status: 'attached',
      via: 'platform_meta',
    });
    expect(fakeConsole.calls).toHaveLength(0);
  });

  it('admin confirm refuses a joint row (use Share now)', async () => {
    await jointOn();
    const { channel } = await connect();
    await WhatsAppChannelModel.updateOne(
      { _id: channel.id },
      { $set: { 'creditLine.status': 'failed' } },
    );
    const err = await failure(
      w.svc.confirmCreditLine(channel.id, true, { ...userActor(), platform: true }),
    );
    expect(err).toMatchObject({ code: 'CONFLICT_INVALID_STATE', status: 409 });
    expect(err?.message).toMatch(/Share now/);
  });
});

describe('share job (JS)', () => {
  it('waits for the delay, shares, resumes setup → connected and registered', async () => {
    await jointOn();
    const signup = fakeSignup();
    const ids = idsFor(signup);
    const { channel } = await connect(signup);
    expect((await w.svc.jointShareSweep()).due).toBe(0);
    await relayedMinutesAgo(channel.id, 5);
    const result = await w.svc.jointShareSweep();
    expect(result).toMatchObject({ due: 1, attached: 1, resumed: 1, stopped: null });
    expect(fakeConsole.calls.at(-1)).toEqual({
      op: 'share',
      input: { businessId: ids.businessId, wabaId: ids.wabaId, currency: 'INR' },
    });
    const ch = (await row(channel.id))!;
    expect(ch.status).toBe('connected');
    expect(ch.creditLine).toMatchObject({ via: 'pinnacle_joint', status: 'attached', error: null });
    expect(ch.creditLine.sharedAt).toBeInstanceOf(Date);
    expect(ch.registration.status).toBe('registered');
    expect(await w.fake.isRegistered(ids.phoneNumberId)).toBe(true);
    const audit = await AuditLogModel.findOne({
      action: 'whatsapp.credit_line_attached',
      'target.id': channel.id,
    }).lean();
    expect(audit?.meta).toMatchObject({ via: 'pinnacle_joint' });
    expect(creditLineInactive(ch)).toBe(false);
  });

  it('a longer delay setting is respected', async () => {
    await jointOn(KEY, { shareDelayMinutes: 10 });
    const { channel } = await connect();
    await relayedMinutesAgo(channel.id, 5);
    expect((await w.svc.jointShareSweep()).due).toBe(0);
    await relayedMinutesAgo(channel.id, 11);
    expect((await w.svc.jointShareSweep()).attached).toBe(1);
  });

  it('failures count attempts; the fifth marks the line failed and rings support', async () => {
    await jointOn();
    const { channel } = await connect();
    await relayedMinutesAgo(channel.id, 5);
    for (let i = 1; i <= 5; i += 1) {
      fakeConsole.failNext('share', fakeConsoleFailure(`try ${String(i)}`));
      expect((await w.svc.jointShareSweep()).failed).toBe(1);
    }
    const ch = (await row(channel.id))!;
    expect(ch.creditLine).toMatchObject({ status: 'failed', attempts: 5, error: 'try 5' });
    expect(ch.statusReason).toEqual({
      code: 'credit_line_failed',
      message: "WhatsApp billing for this number couldn't be activated. Support has been told.",
      step: 'billing',
    });
    expect(await platformBells()).toBe(1);
    expect((await w.svc.jointShareSweep()).due).toBe(0);
    // Retry setup / the health pass never restart a failed share
    await w.svc.retrySetup(acc.account._id, channel.id, userActor(ownerId));
    await w.svc.syncChannel((await row(channel.id))!, userActor(ownerId));
    expect((await row(channel.id))?.creditLine).toMatchObject({ status: 'failed', attempts: 5 });
    expect((await w.svc.jointShareSweep()).due).toBe(0);
    // only superadmin Share now starts again (no new relay)
    const shared = await w.svc.jointShareNow(channel.id, { ...userActor(), platform: true });
    expect(shared.creditLine).toMatchObject({ status: 'attached' });
    expect(fakeConsole.calls.filter((c) => c.op === 'relay')).toHaveLength(1);
  });

  it('one sweep at a time; Share now and the sweep never share one number together', async () => {
    await jointOn();
    const { channel } = await connect();
    await relayedMinutesAgo(channel.id, 5);
    await w.redis.set(JOINT_SHARE_LOCK, '1', 'PX', 60_000);
    expect((await w.svc.jointShareSweep()).stopped).toBe('locked');
    await w.redis.del(JOINT_SHARE_LOCK);
    await w.redis.set(`wa:joint-share:ch:${channel.id}`, '1', 'PX', 60_000);
    expect((await w.svc.jointShareSweep()).attached).toBe(0);
    expect(
      (await failure(w.svc.jointShareNow(channel.id, { ...userActor(), platform: true })))?.code,
    ).toBe('CONFLICT_INVALID_STATE');
    await w.redis.del(`wa:joint-share:ch:${channel.id}`);
    expect((await w.svc.jointShareSweep()).attached).toBe(1);
    expect(await w.redis.exists(JOINT_SHARE_LOCK)).toBe(0);
  });

  it('a pause racing the share wins, but sharedAt is recorded (resume → active)', async () => {
    await jointOn();
    const { channel } = await connect();
    await relayedMinutesAgo(channel.id, 5);
    const admin = { ...userActor(), platform: true };
    const real = fakeConsole.shareCreditLine.bind(fakeConsole);
    w.ctx.jointConsole = {
      ...fakeConsole,
      relayEmbeddedDetails: fakeConsole.relayEmbeddedDetails.bind(fakeConsole),
      shareCreditLine: async (key, input) => {
        await w.svc.jointDisable(channel.id, 'Paused meanwhile', admin);
        return real(key, input);
      },
    };
    try {
      expect((await w.svc.jointShareSweep()).attached).toBe(0);
    } finally {
      w.ctx.jointConsole = fakeConsole;
    }
    const ch = (await row(channel.id))!;
    expect(ch.creditLine.status).toBe('suspended');
    expect(ch.creditLine.sharedAt).toBeInstanceOf(Date);
    expect((await w.svc.jointEnable(channel.id, admin)).creditLine.status).toBe('attached');
  });

  it('an invalid console key stops the run without counting attempts', async () => {
    await jointOn();
    const { channel } = await connect();
    await relayedMinutesAgo(channel.id, 5);
    await jointOn('js_bad_console_key_2');
    const result = await w.svc.jointShareSweep();
    expect(result.stopped).toBe('key_invalid');
    expect((await row(channel.id))?.creditLine).toMatchObject({
      status: 'pending_share',
      attempts: 0,
    });
    await w.svc.jointShareSweep();
    expect(await platformBells()).toBe(1);
  });
});

describe('pause / resume / share now (JS)', () => {
  it('pause stops sends and setup; resume of a shared line connects again', async () => {
    await jointOn();
    const { channel } = await connect();
    await relayedMinutesAgo(channel.id, 5);
    await w.svc.jointShareSweep();
    const admin = { ...userActor(), platform: true };
    const paused = await w.svc.jointDisable(channel.id, 'Unpaid invoices', admin);
    expect(paused).toMatchObject({
      status: 'action_needed',
      statusReason: { code: 'credit_line_suspended', step: 'billing' },
      creditLine: { status: 'suspended', suspendReason: 'Unpaid invoices' },
    });
    expect(creditLineInactive(paused)).toBe(true);
    // Retry setup / the health pass keep it paused
    await w.svc.retrySetup(acc.account._id, channel.id, userActor(ownerId));
    expect((await row(channel.id))?.statusReason?.code).toBe('credit_line_suspended');
    expect((await failure(w.svc.jointDisable(channel.id, 'again', admin)))?.code).toBe(
      'CONFLICT_INVALID_STATE',
    );
    const resumed = await w.svc.jointEnable(channel.id, admin);
    expect(resumed).toMatchObject({
      status: 'connected',
      creditLine: { status: 'attached', suspendedAt: null, suspendReason: null },
    });
    expect(
      (
        await AuditLogModel.find({
          'target.id': channel.id,
          action: /credit_line_(suspended|resumed)/,
        })
          .sort({ at: 1 })
          .lean()
      ).map((a) => [a.action, (a.meta as { to?: string }).to ?? null]),
    ).toEqual([
      ['whatsapp.credit_line_suspended', null],
      ['whatsapp.credit_line_resumed', 'attached'],
    ]);
  });

  it('resume before the first share waits for the job; share now attaches at once', async () => {
    await jointOn();
    const { channel } = await connect();
    const admin = { ...userActor(), platform: true };
    await w.svc.jointDisable(channel.id, 'Check KYC', admin);
    const resumed = await w.svc.jointEnable(channel.id, admin);
    expect(resumed).toMatchObject({
      status: 'action_needed',
      statusReason: { code: 'credit_line_pending' },
      creditLine: { status: 'pending_share' },
    });
    // share now ignores the delay
    const shared = await w.svc.jointShareNow(channel.id, admin);
    expect(shared).toMatchObject({ status: 'connected', creditLine: { status: 'attached' } });
    expect((await failure(w.svc.jointShareNow(channel.id, admin)))?.code).toBe(
      'CONFLICT_INVALID_STATE',
    );
  });

  it('share now: partner refusal → 502 words; bad key → 422; not a joint number → 409', async () => {
    await jointOn();
    const { channel } = await connect();
    const admin = { ...userActor(), platform: true };
    fakeConsole.failNext('share', fakeConsoleFailure('Try later'));
    const partner = await failure(w.svc.jointShareNow(channel.id, admin));
    expect(partner).toMatchObject({
      code: 'JOINT_SOLUTION_PARTNER_ERROR',
      details: [{ path: 'partner', message: 'Try later' }],
    });
    expect((await row(channel.id))?.creditLine).toMatchObject({ attempts: 1, error: 'Try later' });
    await jointOn('js_bad_console_key_3');
    expect((await failure(w.svc.jointShareNow(channel.id, admin)))?.code).toBe(
      'JOINT_SOLUTION_KEY_INVALID',
    );
    const bsp = await insertChannel({ accountId: acc.account._id });
    expect((await failure(w.svc.jointShareNow(bsp._id.toString(), admin)))?.code).toBe(
      'CONFLICT_INVALID_STATE',
    );
    await PlatformSettingsModel.deleteOne({ key: 'whatsappJointSolution' });
    expect((await failure(w.svc.jointShareNow(channel.id, admin)))?.code).toBe(
      'JOINT_SOLUTION_NOT_CONFIGURED',
    );
  });
});

describe('send gate (JS)', () => {
  const jointRow = (status: string) =>
    insertChannel({
      creditLine: {
        status: status as WhatsAppChannelDoc['creditLine']['status'],
        via: 'pinnacle_joint',
        allocationConfigId: null,
        error: null,
        at: null,
      },
    });

  it('refuses a joint number until its line is attached; other numbers are never refused', async () => {
    for (const status of ['pending_share', 'suspended', 'failed']) {
      const ch = await jointRow(status);
      const conversation = { channelId: ch._id } as unknown as ConversationDoc;
      expect((await failure(assertCanSend(conversation, new Date())))?.code).toBe(
        'WA_CREDIT_LINE_INACTIVE',
      );
      expect(() => assertCreditLineActive(ch.toObject())).toThrow(/not active/);
    }
    const ok = await jointRow('attached');
    expect(creditLineInactive(ok.toObject())).toBe(false);
    for (const over of [
      { creditLine: { status: 'failed', allocationConfigId: null, error: null, at: null } },
      { provider: 'pinnacle', creditLine: { status: 'partner_pending' } },
      { metaPayer: 'customer', creditLine: { status: 'not_needed' } },
    ] as Partial<WhatsAppChannelDoc>[]) {
      expect(creditLineInactive((await insertChannel(over)).toObject())).toBe(false);
    }
  });

  it('the dial guard refuses business-initiated calls too', async () => {
    const ch = (await jointRow('suspended')).toObject() as WhatsAppChannelDoc;
    const never = () => Promise.reject(new Error('not reached'));
    const result = await checkDial({
      now: new Date(),
      whatsappEnabled: true,
      channel: ch,
      contact: null,
      mode: 'human',
      program: null,
      viewOnly: false,
      permission: never,
      capacity: { active: 0, max: 10 },
      liveCalls: never,
    });
    expect(result).toEqual({
      ok: false,
      code: 'WA_CREDIT_LINE_INACTIVE',
      reason: 'credit_line_inactive',
    });
  });
});
