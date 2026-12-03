import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Redis } from 'ioredis';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FAKE_PINNACLE_KEY_PREFIXES, graphError, providerUnsupported } from '../../src/core/meta';
import { partnerFailed, partnerNotFound } from '../../src/core/meta/fake-pinnacle';
import { FakeTts } from '../../src/core/voice/providers';
import { TtsCache } from '../../src/core/voice/tts-cache';
import { AccountModel } from '../../src/db/models/account.model';
import { AuditLogModel } from '../../src/db/models/audit-log.model';
import { CallModel, type CallDoc } from '../../src/db/models/call.model';
import { ContactModel } from '../../src/db/models/contact.model';
import { MetaCallErrorModel } from '../../src/db/models/meta-call-error.model';
import { NotificationModel } from '../../src/db/models/notification.model';
import {
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../src/db/models/whatsapp-channel.model';
import { CallRegistry } from '../../src/modules/calls/registry';
import type { CallIO, CallScript } from '../../src/modules/calls/session';
import { sealSecret } from '../../src/modules/whatsapp/context';
import { pinnacleWebhookUrl } from '../../src/modules/whatsapp/pinnacle-webhooks.service';
import { CallControlBus } from '../../src/modules/whatsapp-calling/bus';
import { createCallingReadiness } from '../../src/modules/whatsapp-calling/readiness';
import {
  createCallingRuntime,
  type CallingRuntime,
} from '../../src/modules/whatsapp-calling/runtime';
import { createLogger, setLogger } from '../../src/shared/logger';
import { createTestAccount } from '../helpers/auth';
import { emptyResult, ensureRateCard } from '../helpers/calls';
import { useTestDb } from '../helpers/db';
import { useCapturedEmail } from '../helpers/email';
import { createAgentDoc } from '../helpers/flows';
import { useInboxWorld } from '../helpers/inbox';
import { flushPrefix, requireRedis, uniquePrefix } from '../helpers/redis';
import { expectNoUdpHandles } from '../helpers/udp';

useTestDb();
useCapturedEmail();
const world = useInboxWorld({
  FAKE_META_CALL_DELAYS_MS: '20,40,80',
  PINNACLE_ENABLED: 'true',
  // calls at any hour (the fake Meta outside production)
  WA_CALL_WINDOW_IGNORED: 'true',
});
const { state } = world;
const prefix = `${uniquePrefix('wa-pn')}:`;
const recordingDir = mkdtempSync(join(tmpdir(), 'cav-wa-pn-'));
const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });

let redis: Redis;
let sub: Redis;
let bus: CallControlBus;
let runtime: CallingRuntime;
let users: Awaited<ReturnType<typeof world.setup>>['users'];
let online: string[] = [];
let currentIo: CallIO | null = null;
let sequence = 0;
let apiKey = '';

/** The fake's events reach us like a managed number's: through the partner relay. */
const relayEvents = async (payload: Record<string, unknown>) => {
  await world.deliver(payload);
};

/** An AI program that waits until the customer hangs up. */
const program = (): CallScript => {
  let finish: () => void = () => undefined;
  return {
    run: (io) =>
      new Promise((resolve) => {
        currentIo = io;
        finish = () => resolve('transferred');
      }),
    stop: () => {
      finish();
      return Promise.resolve();
    },
    result: () => emptyResult({ aiSeconds: 1 }),
  };
};

beforeAll(async () => {
  setLogger(logger);
  const connection = await requireRedis();
  redis = connection.client;
  sub = new Redis(connection.url);
  bus = new CallControlBus({ redis, subscriber: sub, prefix, nodeId: 'pn-media' });
  await bus.start();
  await ensureRateCard();
  const platform = await createTestAccount({
    isPlatform: true,
    slug: `platform-pn-calls-${String(Date.now())}`,
    name: 'Platform',
  });
  await platform.addUser('owner', { platformRole: 'superadmin' });
  runtime = createCallingRuntime({
    ctx: world.w.ctx,
    service: world.w.svc,
    inbox: state.ix,
    bus,
    calls: {
      logger,
      registry: new CallRegistry(redis, prefix),
      tts: new TtsCache({ tts: new FakeTts(), storage: world.storage }),
      storage: world.storage,
      recordingDir,
      scriptFor: () => Promise.resolve({ script: program(), voice: 'coral', language: 'hinglish' }),
      onlineUsers: () => Promise.resolve(online),
      peer: { bindAddress: '127.0.0.1' },
      tickets: {
        issue: () => Promise.resolve({ ticket: 'wst_pn', expiresAt: new Date().toISOString() }),
      },
    },
  });
  state.h.calling = runtime.hooks;
  // the fake's call events reach us the way a managed number's would: the partner relay
  world.w.fake.setWebhookEmitter(relayEvents);
});

afterAll(async () => {
  await runtime.calls?.shutdown();
  await world.w.fake.stopCalls();
  await bus.stop();
  sub.disconnect();
  await flushPrefix(redis, prefix);
  rmSync(recordingDir, { recursive: true, force: true });
  setLogger(undefined);
  await expectNoUdpHandles();
});

/** A connected number turned into a managed (Pinnacle) one with calling on. */
const managed = async (keyPrefix: string = FAKE_PINNACLE_KEY_PREFIXES.valid) => {
  const setup = await world.setup();
  users = setup.users;
  const number = await world.w.pinnacle.seedManagedNumber({
    businessName: setup.signup.businessName,
    phone: setup.signup.phone,
    keyPrefix,
  });
  apiKey = number.apiKey;
  await WhatsAppChannelModel.updateOne(
    { _id: state.channel._id },
    {
      $set: {
        provider: 'pinnacle',
        tokenSealed: sealSecret(world.w.ctx, number.apiKey),
        'calling.status': 'enabled',
        creditLine: { status: 'partner_active', allocationConfigId: null, error: null, at: null },
        pinnacle: {
          webhookSecretSealed: null,
          webhookUrl: null,
          webhookSetAt: new Date(),
          keyLast4: number.apiKey.slice(-4),
          keyCheckedAt: new Date(),
          lastBalanceErrorAt: null,
          addedBy: null,
        },
      },
    },
  );
  await world.w.fake.updateCallingSettings(state.token, state.channel.phoneNumberId ?? '', {
    status: 'ENABLED',
  });
  state.channel = (await WhatsAppChannelModel.findById(state.channel._id)
    .select('+tokenSealed')
    .lean<WhatsAppChannelDoc>())!;
  world.w.pinnacle.calls.length = 0;
  currentIo = null;
};

const calls = () => runtime.calls!;
const query = (id: string) => CallModel.findById(id).lean<CallDoc>();
const ended = (id: string) =>
  vi.waitFor(
    async () => {
      const row = await query(id);
      expect(['completed', 'failed', 'canceled', 'no_answer', 'busy']).toContain(row?.status);
      return row!;
    },
    { timeout: 15_000, interval: 50 },
  );
const pinOps = () => world.w.pinnacle.calls.map((c) => c.op);

const incoming = async () => {
  sequence += 1;
  const { waCallId } = await world.w.fake.userCall(
    state.channel.phoneNumberId ?? '',
    `91900006${String(sequence).padStart(5, '0')}`,
  );
  const call = await vi.waitFor(
    async () => {
      const row = await CallModel.findOne({ 'whatsapp.waCallId': waCallId }).lean<CallDoc>();
      expect(row).toBeTruthy();
      return row!;
    },
    { timeout: 10_000 },
  );
  return { id: call._id.toString(), waCallId };
};

const aiRoute = async (route: 'ai' | 'team_then_ai') => {
  const agentId = await createAgentDoc(state.acc.account._id, 'Managed AI');
  await WhatsAppChannelModel.updateOne(
    { _id: state.channel._id },
    {
      $set: {
        'calling.inbound.route': route,
        'calling.inbound.aiProgram': { kind: 'agent', id: agentId },
      },
    },
  );
  return agentId;
};

describe('WhatsApp calling on a managed (Pinnacle) number (PN-T7)', () => {
  beforeEach(async () => {
    await redis.del('wa:pinnacle:balance-alert');
  });

  it('incoming call answered by the AI: pre_accept / accept / terminate go to the partner', async () => {
    await managed();
    await aiRoute('ai');
    const call = await incoming();
    await vi.waitFor(() => expect(currentIo).not.toBeNull(), { timeout: 10_000 });
    expect(pinOps()).toEqual(expect.arrayContaining(['preAcceptCall', 'acceptCall']));
    await world.w.fake.userHangup(call.waCallId);
    expect((await ended(call.id)).status).toBe('completed');
  });

  it('team then AI: nobody online → the AI answers on the partner line', async () => {
    await managed();
    const agentId = await aiRoute('team_then_ai');
    online = [];
    const call = await incoming();
    await vi.waitFor(() => expect(currentIo).not.toBeNull(), { timeout: 10_000 });
    expect(await query(call.id)).toMatchObject({
      mode: 'ai',
      source: { kind: 'agent', agentId: new Types.ObjectId(agentId) },
    });
    expect(pinOps()).toContain('acceptCall');
    await world.w.fake.userHangup(call.waCallId);
    await ended(call.id);
  });

  it('outgoing AI call: connect goes to the partner, the connect webhook comes back through the relay', async () => {
    await managed();
    await AccountModel.updateOne(
      { _id: state.acc.account._id },
      {
        $set: {
          'settings.callingWindow': { start: '00:00', end: '23:59', days: [0, 1, 2, 3, 4, 5, 6] },
        },
      },
    );
    sequence += 1;
    const waId = `91900005${String(sequence).padStart(5, '0')}`;
    const contact = await ContactModel.create({
      accountId: state.acc.account._id,
      phoneE164: `+${waId}`,
      source: { type: 'manual' },
    });
    await world.w.fake.setCallPermission(state.channel.phoneNumberId ?? '', waId, 'temporary');
    const res = await calls().startOutbound(
      {
        type: 'user',
        id: users.agent.user._id,
        accountId: state.acc.account._id,
        userId: users.agent.user._id,
      },
      {
        channelId: state.channel._id.toString(),
        contactId: contact._id.toString(),
        mode: 'ai',
        program: { kind: 'agent', id: await createAgentDoc(state.acc.account._id, 'Out') },
      },
    );
    expect(pinOps()).toContain('startCall');
    await vi.waitFor(() => expect(currentIo).not.toBeNull(), { timeout: 15_000 });
    const row = await query(res.callId);
    if (row?.whatsapp?.waCallId) await world.w.fake.userHangup(row.whatsapp.waCallId);
    await ended(res.callId);
  });

  it('partner balance low on an outgoing call: failed, superadmins rung once', async () => {
    await managed(FAKE_PINNACLE_KEY_PREFIXES.balanceLow);
    sequence += 1;
    const waId = `91900004${String(sequence).padStart(5, '0')}`;
    const contact = await ContactModel.create({
      accountId: state.acc.account._id,
      phoneE164: `+${waId}`,
      source: { type: 'manual' },
    });
    await world.w.fake.setCallPermission(state.channel.phoneNumberId ?? '', waId, 'temporary');
    await AccountModel.updateOne(
      { _id: state.acc.account._id },
      {
        $set: {
          'settings.callingWindow': { start: '00:00', end: '23:59', days: [0, 1, 2, 3, 4, 5, 6] },
        },
      },
    );
    const outcome = await calls()
      .startOutbound(
        {
          type: 'user',
          id: users.agent.user._id,
          accountId: state.acc.account._id,
          userId: users.agent.user._id,
        },
        {
          channelId: state.channel._id.toString(),
          contactId: contact._id.toString(),
          mode: 'human',
        },
      )
      .catch((err: unknown) => err);
    expect(outcome).toMatchObject({ code: 'WA_PROVIDER_BALANCE_LOW' });
    expect(
      await NotificationModel.countDocuments({ type: 'whatsapp.provider_balance_low' }),
    ).toBeGreaterThanOrEqual(1);
    expect(
      (await WhatsAppChannelModel.findById(state.channel._id).lean())?.pinnacle?.lastBalanceErrorAt,
    ).toBeInstanceOf(Date);
  });

  it('settings: the partner refusing calling → unavailable (provider_unsupported), 422', async () => {
    await managed();
    world.w.pinnacle.failNext(
      'updateCallingSettings',
      providerUnsupported('updateCallingSettings'),
    );
    const err: unknown = await runtime.settings
      .updateCalling(
        { type: 'user', id: users.owner.user._id },
        state.acc.account._id,
        state.channel._id.toString(),
        { callIconVisibility: 'DISABLE_ALL' },
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'WA_PROVIDER_UNSUPPORTED' });
    expect((await WhatsAppChannelModel.findById(state.channel._id).lean())?.calling).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'provider_unsupported',
    });
  });

  it('readiness: partner webhook / key items, never our Meta app checks', async () => {
    await managed();
    world.w.fake.calls.length = 0;
    const ch = (await WhatsAppChannelModel.findById(state.channel._id).lean<WhatsAppChannelDoc>())!;
    const readiness = createCallingReadiness({
      ctx: world.w.ctx,
      token: () => Promise.resolve({ channel: ch, token: apiKey }),
    });
    const { items } = await readiness.read(ch);
    expect(items.find((i) => i.key === 'calls_webhook')).toMatchObject({
      ok: true,
      detail: 'Partner webhook set — calls events reach us',
    });
    expect(items.find((i) => i.key === 'app_permission')).toMatchObject({
      ok: true,
      detail: 'Partner API key valid',
    });
    const ops = world.w.fake.calls.map((c) => c.op);
    expect(ops).not.toContain('getAppSubscriptions');
    expect(ops).not.toContain('debugToken');
  });
});

/**
 * WPC: a managed number as the old code left it (locked "partner doesn't support"), with our
 * webhook at Pinnacle — the panel must unlock and turn calling on through Pinnacle.
 */
const lockedByOldRead = async () => {
  // the setup's own settings writes must not come back as webhooks after the lock below
  world.w.fake.setWebhookEmitter(() => Promise.resolve());
  await managed();
  const pnid = state.channel.phoneNumberId ?? '';
  await world.w.pinnacle.overwriteWebhook(pnid, {
    url: pinnacleWebhookUrl(world.w.ctx.env, state.channel._id),
    headers: {},
  });
  await world.w.fake.updateCallingSettings(state.token, pnid, { status: 'DISABLED' });
  await WhatsAppChannelModel.updateOne(
    { _id: state.channel._id },
    {
      $set: {
        'calling.status': 'unavailable',
        'calling.unavailableReason': 'provider_unsupported',
        'calling.lastError': "The WhatsApp partner doesn't support calling on this number",
      },
    },
  );
  await new Promise((r) => setTimeout(r, 50));
  world.w.fake.setWebhookEmitter(relayEvents);
  world.w.pinnacle.calls.length = 0;
  world.w.pinnacle.settingsWrites.length = 0;
};
const ownerActor = () => ({ type: 'user' as const, id: users.owner.user._id });
const accountId = () => state.acc.account._id;
const channelId = () => state.channel._id.toString();
const row = async () => (await WhatsAppChannelModel.findById(state.channel._id).lean())?.calling;
const turnOn = async () => {
  await runtime.settings.syncNow(accountId(), channelId());
  return runtime.settings.updateCalling(ownerActor(), accountId(), channelId(), {
    status: 'enabled',
  });
};

describe('calls via Pinnacle — settings, readiness, calls (WPC)', () => {
  beforeEach(async () => {
    await redis.del('wa:pinnacle:balance-alert');
  });

  it('Read again clears the old lock and never reads settings (Pinnacle has no GET)', async () => {
    await lockedByOldRead();
    const view = await runtime.settings.syncNow(accountId(), channelId());
    expect(view).toMatchObject({
      status: 'disabled',
      unavailableReason: null,
      lastError: null,
      settingsSource: 'partner_write',
    });
    expect(pinOps()).not.toContain('getPhoneSettings');
    expect(pinOps()).toEqual(expect.arrayContaining(['getUserDetails', 'getWebhook']));
  });

  it('turning calling on sends the whole calling object to Pinnacle, no read-back', async () => {
    await lockedByOldRead();
    const view = await turnOn();
    expect(view).toMatchObject({ status: 'enabled', settingsSource: 'partner_write' });
    // call hours off with no time slot are not sent (Meta refuses an empty weekly list)
    expect(world.w.pinnacle.settingsWrites.at(-1)?.calling).toEqual({
      status: 'ENABLED',
      callIconVisibility: 'DEFAULT',
      callbackPermissionStatus: 'DISABLED',
    });
    expect(pinOps()).not.toContain('getPhoneSettings');
    expect(
      await AuditLogModel.countDocuments({
        action: 'whatsapp.calling_settings_updated',
        'target.id': channelId(),
      }),
    ).toBeGreaterThanOrEqual(1);
    // a later change keeps the status in the full body
    await runtime.settings.updateCalling(ownerActor(), accountId(), channelId(), {
      callbackPermission: true,
    });
    expect(world.w.pinnacle.settingsWrites.at(-1)?.calling).toMatchObject({
      status: 'ENABLED',
      callbackPermissionStatus: 'ENABLED',
    });
    // the relayed account_settings_update of each write arrives later; the last one wins
    await vi.waitFor(
      async () =>
        expect(await row()).toMatchObject({ status: 'enabled', callbackPermission: true }),
      { timeout: 10_000 },
    );
  });

  it('Pinnacle refusing the change: 502 with its words, our row unchanged, numbers masked', async () => {
    await lockedByOldRead();
    await runtime.settings.syncNow(accountId(), channelId());
    world.w.pinnacle.failNext(
      'updateCallingSettings',
      partnerFailed('Voice not enabled for 919876543210'),
    );
    const err = (await runtime.settings
      .updateCalling(ownerActor(), accountId(), channelId(), { status: 'enabled' })
      .catch((e: unknown) => e)) as { code: string; details: { message: string }[] };
    expect(err.code).toBe('WA_PARTNER_CALLING_FAILED');
    expect(err.details[0]?.message).toBe('Voice not enabled for …3210');
    const after = await row();
    expect(after?.status).toBe('disabled');
    expect(after?.lastError).toContain('…3210');
    expect(after?.lastError).not.toContain('919876543210');
  });

  it('a 404 on the write = Pinnacle refused calling: unavailable with its message; Read again unlocks', async () => {
    await lockedByOldRead();
    await runtime.settings.syncNow(accountId(), channelId());
    world.w.pinnacle.failNext('updateCallingSettings', partnerNotFound('Voice API not found'));
    const err = (await runtime.settings
      .updateCalling(ownerActor(), accountId(), channelId(), { status: 'enabled' })
      .catch((e: unknown) => e)) as { code: string; details?: { message: string }[] };
    expect(err.code).toBe('WA_PROVIDER_UNSUPPORTED');
    expect(err.details?.[0]?.message).toContain('Voice API not found');
    expect(await row()).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'provider_unsupported',
      lastError: expect.stringContaining('Voice API not found') as string,
    });
    expect((await runtime.settings.syncNow(accountId(), channelId())).status).toBe('disabled');
  });

  it("Meta's own error relayed by Pinnacle: mapped as usual, its words kept on the number", async () => {
    await lockedByOldRead();
    await runtime.settings.syncNow(accountId(), channelId());
    world.w.pinnacle.failNext(
      'updateCallingSettings',
      graphError(400, {
        error: { code: 100, type: 'OAuthException', message: 'Invalid parameter call_hours' },
      }),
    );
    const err = (await runtime.settings
      .updateCalling(ownerActor(), accountId(), channelId(), { status: 'enabled' })
      .catch((e: unknown) => e)) as { code: string };
    expect(err.code).toBe('META_API_ERROR');
    expect(await row()).toMatchObject({
      status: 'disabled',
      lastError: expect.stringContaining('Invalid parameter call_hours') as string,
    });
  });

  it('call hours with time slots go in every write (the whole calling object)', async () => {
    await lockedByOldRead();
    await turnOn();
    const weekly = [{ day: 'MONDAY' as const, open: '0900', close: '1800' }];
    await runtime.settings.updateCalling(ownerActor(), accountId(), channelId(), {
      callHours: { enabled: true, timezone: 'Asia/Kolkata', weekly, holidays: [] },
    });
    await runtime.settings.updateCalling(ownerActor(), accountId(), channelId(), {
      callbackPermission: true,
    });
    expect(world.w.pinnacle.settingsWrites.at(-1)?.calling).toEqual({
      status: 'ENABLED',
      callIconVisibility: 'DEFAULT',
      callHours: { status: 'ENABLED', timezoneId: 'Asia/Kolkata', weekly, holidays: [] },
      callbackPermissionStatus: 'ENABLED',
    });
  });

  it('Read again with the webhook pointing elsewhere: says so, keeps the status', async () => {
    await lockedByOldRead();
    await turnOn();
    await world.w.pinnacle.overwriteWebhook(state.channel.phoneNumberId ?? '', {
      url: 'https://elsewhere.example/hook',
      headers: {},
    });
    const view = await runtime.settings.syncNow(accountId(), channelId());
    expect(view.status).toBe('enabled');
    expect(view.lastError).toContain('webhook does not point to us');
  });

  it('the daily sync never reads settings or locks a Pinnacle number', async () => {
    await lockedByOldRead();
    await turnOn();
    world.w.pinnacle.calls.length = 0;
    await runtime.settings.syncAll();
    expect(pinOps()).not.toContain('getPhoneSettings');
    expect(await row()).toMatchObject({ status: 'enabled', unavailableReason: null });
  });

  it('a relayed account_settings_update is applied without a read', async () => {
    await lockedByOldRead();
    await turnOn();
    world.w.pinnacle.calls.length = 0;
    // the customer-facing setting changes at WhatsApp → the partner relays the webhook
    await world.w.fake.updateCallingSettings(state.token, state.channel.phoneNumberId ?? '', {
      status: 'DISABLED',
    });
    await vi.waitFor(async () => expect((await row())?.status).toBe('disabled'), {
      timeout: 10_000,
    });
    expect(pinOps()).not.toContain('getPhoneSettings');
  });

  it('readiness: Pinnacle calls are enough (Meta direct optional); a refusal blocks', async () => {
    await lockedByOldRead();
    await runtime.settings.syncNow(accountId(), channelId());
    const ready = await runtime.settings.readiness(accountId(), channelId());
    expect(ready.items.find((i) => i.key === 'partner_calling')).toMatchObject({
      ok: true,
      detail: 'Calls via Pinnacle (partner API)',
    });
    expect(ready.items.find((i) => i.key === 'meta_direct')).toMatchObject({ ok: null });
    await WhatsAppChannelModel.updateOne(
      { _id: state.channel._id },
      {
        $set: {
          'calling.unavailableReason': 'provider_unsupported',
          'calling.lastError': 'Pinnacle refused calling on this number: Voice off',
        },
      },
    );
    const blocked = await runtime.settings.readiness(accountId(), channelId());
    expect(blocked.ready).toBe(false);
    expect(blocked.items.find((i) => i.key === 'partner_calling')).toMatchObject({
      ok: false,
      fix: expect.stringContaining('Whatsapp Voice Requests') as string,
    });
  });

  it('an incoming call on a number turned on from the panel: pre_accept / accept go to Pinnacle', async () => {
    await lockedByOldRead();
    await turnOn();
    await aiRoute('ai');
    world.w.pinnacle.calls.length = 0;
    const call = await incoming();
    await vi.waitFor(() => expect(currentIo).not.toBeNull(), { timeout: 10_000 });
    expect(pinOps()).toEqual(expect.arrayContaining(['preAcceptCall', 'acceptCall']));
    await world.w.fake.userHangup(call.waCallId);
    expect((await ended(call.id)).status).toBe('completed');
  });

  it('an outgoing call on a number turned on from the panel: connect goes to Pinnacle', async () => {
    await lockedByOldRead();
    await turnOn();
    await AccountModel.updateOne(
      { _id: state.acc.account._id },
      {
        $set: {
          'settings.callingWindow': { start: '00:00', end: '23:59', days: [0, 1, 2, 3, 4, 5, 6] },
        },
      },
    );
    sequence += 1;
    const waId = `91900003${String(sequence).padStart(5, '0')}`;
    const contact = await ContactModel.create({
      accountId: state.acc.account._id,
      phoneE164: `+${waId}`,
      source: { type: 'manual' },
    });
    await world.w.fake.setCallPermission(state.channel.phoneNumberId ?? '', waId, 'temporary');
    world.w.pinnacle.calls.length = 0;
    const res = await calls().startOutbound(
      {
        type: 'user',
        id: users.agent.user._id,
        accountId: state.acc.account._id,
        userId: users.agent.user._id,
      },
      {
        channelId: channelId(),
        contactId: contact._id.toString(),
        mode: 'ai',
        program: { kind: 'agent', id: await createAgentDoc(state.acc.account._id, 'Out WPC') },
      },
    );
    expect(pinOps()).toContain('startCall');
    await vi.waitFor(() => expect(currentIo).not.toBeNull(), { timeout: 15_000 });
    const call = await query(res.callId);
    if (call?.whatsapp?.waCallId) await world.w.fake.userHangup(call.whatsapp.waCallId);
    await ended(res.callId);
  });

  it('Pinnacle refusing accept: the call fails, the error row keeps its words (via pinnacle)', async () => {
    await lockedByOldRead();
    await turnOn();
    await aiRoute('ai');
    // (a failed pre_accept is tolerated by design — WCF; a failed accept ends the call)
    world.w.pinnacle.failNext('acceptCall', partnerFailed('Call not allowed by partner'));
    const call = await incoming();
    const done = await ended(call.id);
    expect(done.status).not.toBe('completed');
    await vi.waitFor(async () => {
      const err = await MetaCallErrorModel.findOne({ channelId: state.channel._id }).lean();
      expect(err).toMatchObject({
        op: 'calls.accept',
        via: 'pinnacle',
        message: 'Call not allowed by partner',
      });
    });
  });

  it('calling off on the number: incoming calls are refused by our guard', async () => {
    await lockedByOldRead();
    await runtime.settings.syncNow(accountId(), channelId());
    await aiRoute('ai');
    world.w.pinnacle.calls.length = 0;
    await incoming();
    // our guard refuses it: Pinnacle is asked to reject, never to accept
    await vi.waitFor(() => expect(pinOps()).toContain('rejectCall'), { timeout: 10_000 });
    expect(pinOps()).not.toContain('acceptCall');
    expect(pinOps()).not.toContain('preAcceptCall');
  });
});
