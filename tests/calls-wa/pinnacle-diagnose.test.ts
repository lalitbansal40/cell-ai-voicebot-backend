import { describe, expect, it } from 'vitest';

import { FAKE_PINNACLE_KEY_PREFIXES } from '../../src/core/meta';
import { partnerNotFound } from '../../src/core/meta/fake-pinnacle';
import { AuditLogModel } from '../../src/db/models/audit-log.model';
import { MetaCallErrorModel } from '../../src/db/models/meta-call-error.model';
import {
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../src/db/models/whatsapp-channel.model';
import { sealSecret } from '../../src/modules/whatsapp/context';
import { pinnacleWebhookUrl } from '../../src/modules/whatsapp/pinnacle-webhooks.service';
import { createCallingDiagnose } from '../../src/modules/whatsapp-calling/diagnose.service';
import { useTestDb } from '../helpers/db';
import { useInboxWorld } from '../helpers/inbox';
import { userActor } from '../helpers/whatsapp';

/** WPC D8: Test calling API on a managed number runs real, read-only Pinnacle checks. */
useTestDb();
const world = useInboxWorld({ PINNACLE_ENABLED: 'true' });
const { state } = world;

const managed = async (keyPrefix: string = FAKE_PINNACLE_KEY_PREFIXES.valid) => {
  const setup = await world.setup();
  const number = await world.w.pinnacle.seedManagedNumber({
    businessName: setup.signup.businessName,
    phone: setup.signup.phone,
  });
  // a key the partner later refuses: the same number, the key swapped for a refused one
  const apiKey = keyPrefix === FAKE_PINNACLE_KEY_PREFIXES.valid ? number.apiKey : `${keyPrefix}x`;
  await WhatsAppChannelModel.updateOne(
    { _id: state.channel._id },
    {
      $set: {
        provider: 'pinnacle',
        tokenSealed: sealSecret(world.w.ctx, apiKey),
        pinnacle: {
          webhookSecretSealed: null,
          webhookUrl: null,
          webhookSetAt: new Date(),
          keyLast4: apiKey.slice(-4),
          keyCheckedAt: new Date(),
          lastBalanceErrorAt: null,
          addedBy: null,
        },
      },
    },
  );
  await world.w.pinnacle.overwriteWebhook(state.channel.phoneNumberId ?? '', {
    url: pinnacleWebhookUrl(world.w.ctx.env, state.channel._id),
    headers: {},
  });
  const channel = (await WhatsAppChannelModel.findById(state.channel._id)
    .select('+tokenSealed')
    .lean<WhatsAppChannelDoc>())!;
  world.w.pinnacle.calls.length = 0;
  return {
    apiKey,
    diagnose: createCallingDiagnose(world.w.ctx, () => Promise.resolve({ channel, token: apiKey })),
  };
};

const run = (d: Awaited<ReturnType<typeof managed>>, contactPhone?: string) =>
  d.diagnose.diagnose(
    state.acc.account._id,
    state.channel._id.toString(),
    userActor(),
    contactPhone ? { contactPhone } : {},
  );

describe('Test calling API on a managed number (WPC-T6)', () => {
  it('all checks against Pinnacle pass; settings and phone are information only', async () => {
    const d = await managed();
    const result = await run(d, '+919000000077');
    expect(result.steps.map((s) => [s.key, s.ok])).toEqual([
      ['token', true],
      ['phone', null],
      ['settings', null],
      ['webhook', true],
      ['send', true],
      ['permission', false],
    ]);
    expect(result.steps.find((s) => s.key === 'send')?.detail).toContain('reachable');
    expect(result.steps.find((s) => s.key === 'permission')?.detail).toContain('no permission');
    const ops = world.w.pinnacle.calls.map((c) => c.op);
    expect(ops).toEqual(
      expect.arrayContaining([
        'getUserDetails',
        'getWebhook',
        'terminateCall',
        'getCallPermissions',
      ]),
    );
    expect(ops).not.toContain('getPhoneSettings');
    // nothing about the probe is stored as an error; the audit lists only real failures
    const audit = await AuditLogModel.findOne({
      action: 'whatsapp.calling_diagnosed',
      'target.id': state.channel._id.toString(),
    }).lean();
    expect(audit?.meta).toMatchObject({ failedKeys: ['permission'] });
    expect(JSON.stringify(result)).not.toContain(d.apiKey);
    expect(JSON.stringify(result)).not.toContain('919000000077');
  });

  it('a key Pinnacle refuses fails the token and send checks with HTTP 401', async () => {
    const d = await managed(FAKE_PINNACLE_KEY_PREFIXES.invalid);
    const result = await run(d);
    expect(result.steps.find((s) => s.key === 'token')).toMatchObject({
      ok: false,
      httpStatus: 401,
    });
    expect(result.steps.find((s) => s.key === 'send')).toMatchObject({
      ok: false,
      httpStatus: 401,
      detail: expect.stringContaining('refused the API key') as string,
    });
  });

  it('no calls API at Pinnacle (404) fails the send check with its words and records it', async () => {
    const d = await managed();
    world.w.pinnacle.failNext('terminateCall', partnerNotFound('No route for calls'));
    const result = await run(d);
    expect(result.steps.find((s) => s.key === 'send')).toMatchObject({
      ok: false,
      httpStatus: 404,
      detail: expect.stringContaining('No route for calls') as string,
    });
    expect(
      await MetaCallErrorModel.exists({
        channelId: state.channel._id,
        op: 'calls.terminate',
        via: 'pinnacle',
      }),
    ).toBeTruthy();
  });

  it('a webhook pointing elsewhere fails the webhook check', async () => {
    const d = await managed();
    await world.w.pinnacle.overwriteWebhook(state.channel.phoneNumberId ?? '', {
      url: 'https://elsewhere.example/hook',
      headers: {},
    });
    const result = await run(d);
    expect(result.steps.find((s) => s.key === 'webhook')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('elsewhere') as string,
    });
  });
});
