import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  createFakePinnacleConsoleClient,
  type FakePinnacleConsoleClient,
} from '../../src/core/meta';
import { AuditLogModel } from '../../src/db/models/audit-log.model';
import { PlatformSettingsModel } from '../../src/db/models/platform-settings.model';
import { WhatsAppChannelModel } from '../../src/db/models/whatsapp-channel.model';
import { openSecret } from '../../src/modules/whatsapp/context';
import type { WhatsAppJobs } from '../../src/modules/whatsapp/jobs';
import { createTestAccount, tokenFor, type TestAccount, type TestUser } from '../helpers/auth';
import { useTestDb } from '../helpers/db';
import { buildTestApp } from '../helpers/test-app';
import { codeFor, fakeSignup, idsFor, userActor, useWhatsAppWorld } from '../helpers/whatsapp';

useTestDb();
const w = useWhatsAppWorld();

const KEY = 'js_test_route_key_5678';
const jobs: WhatsAppJobs = { enqueueEvent: () => Promise.resolve() };
const app = () => buildTestApp({}, { whatsapp: { ctx: w.ctx, jobs } });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const URL = '/api/v1/admin/whatsapp/joint-solution';

let fakeConsole: FakePinnacleConsoleClient;
let superadmin: TestUser;
let acc: TestAccount;
let owner: TestUser;

beforeAll(async () => {
  fakeConsole = createFakePinnacleConsoleClient();
  w.ctx.jointConsole = fakeConsole;
  const platform = await createTestAccount({
    isPlatform: true,
    slug: `platform-js-routes-${String(Date.now())}`,
    name: 'Platform',
  });
  superadmin = await platform.addUser('owner', { platformRole: 'superadmin' });
});
beforeEach(async () => {
  await PlatformSettingsModel.deleteOne({ key: 'whatsappJointSolution' });
  acc = await createTestAccount();
  owner = await acc.addUser('owner');
});

const put = (body: Record<string, unknown>, token = superadmin.token) =>
  request(app()).put(URL).set(bearer(token)).send(body);

/** A Meta-direct number relayed to Pinnacle (waiting for the share). */
const relayedNumber = async () => {
  expect((await put({ enabled: true, apiKey: KEY })).status).toBe(200);
  const signup = fakeSignup();
  const res = await w.svc.connect({
    accountId: acc.account._id,
    actor: userActor(owner.user._id),
    mode: signup.mode,
    code: codeFor(signup),
    sessionInfo: { wabaId: idsFor(signup).wabaId, phoneNumberId: idsFor(signup).phoneNumberId },
  });
  expect(res.channel.statusReason?.code).toBe('credit_line_pending');
  return res.channel.id;
};

describe('Joint Solution settings (JS)', () => {
  it('defaults off; the key is sealed, shown as last 4 only, never in answers or audit', async () => {
    const first = await request(app()).get(URL).set(bearer(superadmin.token));
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({
      enabled: false,
      keyLast4: null,
      solutionId: null,
      currency: 'INR',
      shareDelayMinutes: 4,
      usageEveryHours: 6,
    });
    const saved = await put({
      enabled: true,
      apiKey: `  ${KEY}  `,
      currency: 'USD',
      shareDelayMinutes: 5,
      usageEveryHours: 3,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({
      enabled: true,
      keyLast4: '5678',
      currency: 'USD',
      shareDelayMinutes: 5,
      usageEveryHours: 3,
    });
    const read = await request(app()).get(URL).set(bearer(superadmin.token));
    for (const body of [saved.body, read.body]) expect(JSON.stringify(body)).not.toContain(KEY);
    const stored = await PlatformSettingsModel.findOne({ key: 'whatsappJointSolution' }).lean<{
      value: { consoleApiKeySealed: string };
    }>();
    expect(stored?.value.consoleApiKeySealed).not.toContain(KEY);
    expect(openSecret(w.ctx, stored?.value.consoleApiKeySealed ?? '')).toBe(KEY);
    const audit = await AuditLogModel.findOne({ action: 'whatsapp.joint_solution_updated' })
      .sort({ at: -1 })
      .lean();
    expect(audit?.meta).toMatchObject({ enabled: true, keyChanged: true, keyCleared: false });
    expect(JSON.stringify(audit)).not.toContain(KEY);
    // a partial update keeps the key; null clears it (and turning on without one is refused)
    expect((await put({ usageEveryHours: 12 })).body.data.keyLast4).toBe('5678');
    const refused = await put({ apiKey: null });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('JOINT_SOLUTION_NOT_CONFIGURED');
    const cleared = await put({ enabled: false, apiKey: null });
    expect(cleared.body.data).toMatchObject({ enabled: false, keyLast4: null });
  });

  it('validation: key without spaces, 8..512; delay 3..30; hours 1..24; known currency', async () => {
    for (const body of [
      { apiKey: 'has a space' },
      { apiKey: 'short' },
      { shareDelayMinutes: 2 },
      { usageEveryHours: 25 },
      { currency: 'JPY' },
      { unknown: true },
    ]) {
      expect((await put(body)).status).toBe(422);
    }
  });

  it('owners and impersonating superadmins get 403', async () => {
    expect((await request(app()).get(URL).set(bearer(owner.token))).status).toBe(403);
    expect((await put({ enabled: false }, owner.token)).status).toBe(403);
    const imp = await tokenFor(owner.user, { imp: superadmin.user._id.toString() });
    expect((await put({ enabled: false }, imp)).status).toBe(403);
  });
});

describe('per-number joint credit line routes (JS)', () => {
  const action = (
    id: string,
    name: string,
    body?: Record<string, unknown>,
    token = superadmin.token,
  ) =>
    request(app())
      .post(`/api/v1/admin/whatsapp/channels/${id}/joint-credit-line/${name}`)
      .set(bearer(token))
      .send(body ?? {});

  it('pause → resume → share now answer the admin channel row', async () => {
    const id = await relayedNumber();
    const paused = await action(id, 'disable', { reason: 'Unpaid invoices' });
    expect(paused.status).toBe(200);
    expect(paused.body.data).toMatchObject({
      id,
      creditLineVia: 'pinnacle_joint',
      creditLineStatus: 'suspended',
      creditLineSuspendReason: 'Unpaid invoices',
      statusReasonCode: 'credit_line_suspended',
    });
    expect(paused.body.data.creditLineSuspendedAt).toEqual(expect.any(String));
    expect(paused.body.data.creditLineRelayedAt).toEqual(expect.any(String));
    const resumed = await action(id, 'enable');
    expect(resumed.body.data).toMatchObject({
      creditLineStatus: 'pending_share',
      creditLineSuspendedAt: null,
      statusReasonCode: 'credit_line_pending',
    });
    const shared = await action(id, 'share');
    expect(shared.status).toBe(200);
    expect(shared.body.data).toMatchObject({
      status: 'connected',
      creditLineStatus: 'attached',
      creditLineError: null,
    });
    expect(shared.body.data.creditLineSharedAt).toEqual(expect.any(String));
    expect((await action(id, 'share')).status).toBe(409);
  });

  it('validation, unknown ids, owners and impersonation', async () => {
    const id = await relayedNumber();
    expect((await action(id, 'disable', { reason: 'x' })).status).toBe(422);
    expect((await action('64b000000000000000000000', 'share')).status).toBe(404);
    expect((await action(id, 'enable')).status).toBe(409);
    expect((await action(id, 'share', {}, owner.token)).status).toBe(403);
    const imp = await tokenFor(owner.user, { imp: superadmin.user._id.toString() });
    expect((await action(id, 'disable', { reason: 'Unpaid' }, imp)).status).toBe(403);
    expect((await WhatsAppChannelModel.findById(id).lean())?.creditLine.status).toBe(
      'pending_share',
    );
  });

  it('share now: Pinnacle refusal → 502 with its words', async () => {
    const id = await relayedNumber();
    fakeConsole.failNext('share');
    const res = await action(id, 'share');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({
      code: 'JOINT_SOLUTION_PARTNER_ERROR',
      details: [{ path: 'partner', message: 'Credit line could not be shared' }],
    });
  });

  it('usage report: shape and range checks', async () => {
    const res = await request(app())
      .get('/api/v1/admin/whatsapp/joint-usage')
      .query({ from: '2026-12-01', to: '2026-12-20' })
      .set(bearer(superadmin.token));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      rows: [],
      totals: { metaCostMicros: 0, capturedMicros: 0, recoveredMicros: 0 },
    });
    const wide = await request(app())
      .get('/api/v1/admin/whatsapp/joint-usage')
      .query({ from: '2026-01-01', to: '2026-12-20' })
      .set(bearer(superadmin.token));
    expect(wide.status).toBe(422);
    // a real calendar date only (no 30 February rolled over to March)
    for (const day of ['2026-02-30', '2026-13-01', '2026-04-31']) {
      const bad = await request(app())
        .get('/api/v1/admin/whatsapp/joint-usage')
        .query({ from: day })
        .set(bearer(superadmin.token));
      expect(bad.status).toBe(422);
      expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect(
      (await request(app()).get('/api/v1/admin/whatsapp/joint-usage').set(bearer(owner.token)))
        .status,
    ).toBe(403);
  });
});
