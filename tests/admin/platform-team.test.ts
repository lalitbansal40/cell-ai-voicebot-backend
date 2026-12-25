import { randomUUID } from 'node:crypto';

import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { MIGRATIONS } from '../../src/db/migrations';
import { AccountModel } from '../../src/db/models/account.model';
import { AuditLogModel } from '../../src/db/models/audit-log.model';
import { RoleModel } from '../../src/db/models/role.model';
import { UserModel } from '../../src/db/models/user.model';
import { createTestAccount, tokenFor, type TestAccount, type TestUser } from '../helpers/auth';
import { useTestDb } from '../helpers/db';
import { requireRedis } from '../helpers/redis';
import { buildTestApp } from '../helpers/test-app';

useTestDb();
const app = buildTestApp({}, { authRateLimit: { limit: 10_000 } });
const PASSWORD = 'amber-otter-canyon-58';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

let platform: TestAccount;
let superadmin: TestUser;
let customer: TestAccount;
let customerOwner: TestUser;
let n = 0;
const uniq = (p: string) => `${p}${String(++n)}-${String(Date.now())}@example.com`;

beforeAll(async () => {
  await requireRedis();
  platform = await createTestAccount({
    isPlatform: true,
    kind: 'platform',
    slug: `platform-t-${String(Date.now())}`,
    name: 'Platform',
  });
  superadmin = await platform.addUser('owner', { platformRole: 'superadmin' });
  customer = await createTestAccount({ name: 'Staff Visible Co' });
  customerOwner = await customer.addUser('owner');
});

const call = (token: string) => ({
  get: (url: string) => request(app).get(`/api/v1/admin${url}`).set(bearer(token)),
  post: (url: string, body: object = {}) =>
    request(app).post(`/api/v1/admin${url}`).set(bearer(token)).send(body),
  patch: (url: string, body: object) =>
    request(app).patch(`/api/v1/admin${url}`).set(bearer(token)).send(body),
  put: (url: string, body: object) =>
    request(app).put(`/api/v1/admin${url}`).set(bearer(token)).send(body),
  del: (url: string) => request(app).delete(`/api/v1/admin${url}`).set(bearer(token)),
});

const addStaff = async (name = 'Ravi Staff') => {
  const email = uniq('staff');
  const res = await call(superadmin.token).post('/platform-team', {
    name,
    email,
    password: PASSWORD,
  });
  expect(res.status).toBe(201);
  const login = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
  expect(login.status).toBe(200);
  return {
    id: res.body.data.id as string,
    email,
    token: login.body.data.accessToken as string,
    login,
  };
};

describe('platform team — superadmin manages members', () => {
  it('adds a staff member who signs in at once with Accounts-only permissions', async () => {
    const staff = await addStaff();
    const user = await UserModel.findById(staff.id).lean();
    expect(user).toMatchObject({
      platformRole: 'staff',
      status: 'active',
      accountId: platform.account._id,
    });
    const role = await RoleModel.findById(user?.roleId).lean();
    expect(role?.key).toBe('viewer');
    expect(staff.login.body.data.user.platformRole).toBe('staff');
    const perms = staff.login.body.data.permissions as string[];
    expect(perms).toEqual(
      expect.arrayContaining(['platform.accounts.read', 'platform.impersonate']),
    );
    expect(perms).not.toContain('platform.billing.manage');
    expect(perms).not.toContain('platform.accounts.manage');
    expect(
      await AuditLogModel.countDocuments({
        action: 'platform.team_member_added',
        'target.id': staff.id,
      }),
    ).toBe(1);

    const list = await call(superadmin.token).get('/platform-team');
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toMatchObject({ platformRole: 'superadmin' });
    expect(list.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: staff.id, platformRole: 'staff', status: 'active' }),
      ]),
    );
    expect(JSON.stringify(list.body)).not.toMatch(/passwordHash|tokenVersion/);
  });

  it('refuses a taken e-mail, a weak password and bad input', async () => {
    const staff = await addStaff();
    const taken = await call(superadmin.token).post('/platform-team', {
      name: 'Dup',
      email: staff.email,
      password: PASSWORD,
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('AUTH_EMAIL_TAKEN');
    const weak = await call(superadmin.token).post('/platform-team', {
      name: 'Weak',
      email: uniq('weak'),
      password: 'abc',
    });
    expect(weak.status).toBe(422);
    expect(
      (await call(superadmin.token).post('/platform-team', { name: 'x', email: 'nope' })).status,
    ).toBe(422);
  });

  it('renames, disables (sessions end), enables, resets the password and removes', async () => {
    const staff = await addStaff();
    const renamed = await call(superadmin.token).patch(`/platform-team/${staff.id}`, {
      name: 'Ravi K',
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.name).toBe('Ravi K');

    expect(
      (await call(superadmin.token).patch(`/platform-team/${staff.id}`, { status: 'disabled' }))
        .status,
    ).toBe(200);
    expect((await call(staff.token).get('/accounts')).status).toBe(401);
    const blocked = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: staff.email, password: PASSWORD });
    expect(blocked.status).not.toBe(200);

    await call(superadmin.token).patch(`/platform-team/${staff.id}`, { status: 'active' });
    const newPassword = 'violet-heron-meadow-31';
    expect(
      (
        await call(superadmin.token).post(`/platform-team/${staff.id}/password`, {
          password: newPassword,
        })
      ).status,
    ).toBe(204);
    const fresh = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: staff.email, password: newPassword });
    expect(fresh.status).toBe(200);

    expect((await call(superadmin.token).del(`/platform-team/${staff.id}`)).status).toBe(204);
    expect((await call(fresh.body.data.accessToken as string).get('/accounts')).status).toBe(401);
    const list = await call(superadmin.token).get('/platform-team');
    expect(list.body.data.some((m: { id: string }) => m.id === staff.id)).toBe(false);
    // the e-mail can be added again
    expect(
      (
        await call(superadmin.token).post('/platform-team', {
          name: 'Back',
          email: staff.email,
          password: PASSWORD,
        })
      ).status,
    ).toBe(201);
  });

  it('never changes a superadmin, and nobody but a superadmin reaches the team routes', async () => {
    const id = superadmin.user._id.toString();
    expect((await call(superadmin.token).patch(`/platform-team/${id}`, { name: 'x' })).status).toBe(
      404,
    );
    expect((await call(superadmin.token).del(`/platform-team/${id}`)).status).toBe(404);
    const staff = await addStaff();
    for (const res of [
      await call(staff.token).get('/platform-team'),
      await call(staff.token).post('/platform-team', {
        name: 'x',
        email: uniq('x'),
        password: PASSWORD,
      }),
      await call(staff.token).patch(`/platform-team/${staff.id}`, { name: 'me' }),
      await call(staff.token).del(`/platform-team/${staff.id}`),
      await call(customerOwner.token).get('/platform-team'),
    ]) {
      expect(res.status).toBe(403);
    }
    expect((await request(app).get('/api/v1/admin/platform-team')).status).toBe(401);
  });
});

describe('platform team — staff is limited to Accounts', () => {
  it('lists, opens (no audit trail) and adds accounts', async () => {
    const staff = await addStaff('Accounts Person');
    const list = await call(staff.token).get('/accounts').query({ limit: 100 });
    expect(list.status).toBe(200);
    expect(
      list.body.data.some((a: { id: string }) => a.id === customer.account._id.toString()),
    ).toBe(true);
    const detail = await call(staff.token).get(`/accounts/${customer.account._id.toString()}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.recentAudit).toEqual([]);
    expect(detail.body.data.whatsappChannels).toEqual([]);
    const superDetail = await call(superadmin.token).get(
      `/accounts/${customer.account._id.toString()}`,
    );
    expect(superDetail.status).toBe(200);

    const made = await call(staff.token).post('/accounts', {
      businessName: 'Made By Staff',
      ownerName: 'Neha',
      ownerEmail: uniq('owner'),
      ownerPassword: PASSWORD,
    });
    expect(made.status).toBe(201);
    const account = await AccountModel.findById(made.body.data.id).lean();
    expect(account?.createdBy).toMatchObject({
      kind: 'staff',
      email: staff.email,
      userId: new Types.ObjectId(staff.id),
    });
    const row = (await call(staff.token).get('/accounts').query({ search: 'Made By Staff' })).body
      .data[0];
    expect(row.createdBy).toEqual({ kind: 'staff', email: staff.email });
    const team = await call(superadmin.token).get('/platform-team');
    expect(team.body.data.find((m: { id: string }) => m.id === staff.id).accountsCreated).toBe(1);
  });

  it('logs in as view / act, never full access', async () => {
    const staff = await addStaff();
    const id = customer.account._id.toString();
    const full = await call(staff.token).post(`/accounts/${id}/impersonate`, { mode: 'full' });
    expect(full.status).toBe(403);
    const view = await call(staff.token).post(`/accounts/${id}/impersonate`, { mode: 'view' });
    expect(view.status).toBe(200);
    expect(view.body.data.impersonation).toMatchObject({ mode: 'view' });
    const act = await call(staff.token).post(`/accounts/${id}/impersonate`, { mode: 'act' });
    expect(act.status).toBe(200);
    // the login-as token is the owner's — it never reaches admin routes
    expect((await call(act.body.data.accessToken as string).get('/accounts')).status).toBe(403);
  });

  it('gets 403 on every superadmin-only route', async () => {
    const staff = await addStaff();
    const id = customer.account._id.toString();
    const api = call(staff.token);
    for (const res of [
      await api.get('/system'),
      await api.post(`/accounts/${id}/suspend`, { reason: 'abuse here' }),
      await api.post(`/accounts/${id}/enable`),
      await api.post(`/accounts/${id}/owner-password`, { password: PASSWORD }),
      await api.patch(`/accounts/${id}/limits`, { dialsPerMinute: 5 }),
      await api.patch(`/accounts/${id}/voice-line`, { voiceLine: 'sip' }),
      await api.get(`/accounts/${id}/wallet`),
      await api.get('/settings/signup'),
      await api.put('/settings/signup', { open: true, resellerSignup: 'open' }),
      await api.get('/whatsapp/joint-solution'),
      await api.get('/account-deletions'),
    ]) {
      expect(res.status).toBe(403);
    }
  });

  it('a staff token on a customer account (forged) is not staff', async () => {
    // platformRole only counts on the user record; a customer user never gets it from a token
    const token = await tokenFor(customerOwner.user);
    expect((await call(token).get('/accounts')).status).toBe(403);
  });
});

describe('created by', () => {
  it('signup → self (own e-mail), superadmin → superadmin e-mail, reseller → reseller user', async () => {
    const email = uniq('self');
    const signed = await request(app).post('/api/v1/auth/signup').send({
      accountType: 'business',
      businessName: 'Self Made Co',
      name: 'Asha',
      email,
      password: PASSWORD,
      acceptTerms: true,
    });
    expect(signed.status).toBe(201);
    const selfAccount = await AccountModel.findById(signed.body.data.account.id).lean();
    expect(selfAccount?.createdBy).toMatchObject({ kind: 'self', email });

    const bySuper = await call(superadmin.token).post('/accounts', {
      businessName: 'Super Made Co',
      ownerName: 'Om',
      ownerEmail: uniq('owner'),
      ownerPassword: PASSWORD,
    });
    expect(bySuper.status).toBe(201);
    const superRow = (
      await call(superadmin.token).get('/accounts').query({ search: 'Super Made Co' })
    ).body.data[0];
    expect(superRow.createdBy).toEqual({ kind: 'superadmin', email: superadmin.user.email });

    const reseller = await createTestAccount({
      kind: 'reseller',
      reseller: {
        status: 'active',
        customersCanTopUp: false,
        approvedAt: null,
        approvedBy: null,
        brand: null,
      },
    });
    const rAdmin = await reseller.addUser('admin');
    const made = await request(app)
      .post('/api/v1/reseller/customers')
      .set(bearer(rAdmin.token))
      .set('Idempotency-Key', randomUUID())
      .send({
        businessName: 'Reseller Made Co',
        ownerName: 'Ravi',
        ownerEmail: uniq('cust'),
        ownerPassword: PASSWORD,
      });
    expect(made.status).toBe(201);
    const row = (
      await call(superadmin.token).get('/accounts').query({ search: 'Reseller Made Co' })
    ).body.data[0];
    expect(row.createdBy).toEqual({ kind: 'reseller', email: rAdmin.user.email });

    const self = (await call(superadmin.token).get('/accounts').query({ search: 'Self Made Co' }))
      .body.data[0];
    expect(self.createdBy).toEqual({ kind: 'self', email });
  });
});

describe('0035-account-created-by', () => {
  it('fills createdBy from the audit trail; no trace → unknown (shown as null); idempotent', async () => {
    const migration = MIGRATIONS.find((m) => m.name === '0035-account-created-by');
    if (!migration) throw new Error('0035 missing');
    expect(MIGRATIONS.at(-1)).toBe(migration);
    const db = mongoose.connection.db;
    if (!db) throw new Error('no db');

    const staffUser = await platform.addUser('viewer', { platformRole: 'staff' });
    const signedUp = await createTestAccount({ name: 'Old Signup' });
    const signedOwner = await signedUp.addUser('owner');
    const byStaff = await createTestAccount({ name: 'Old Staff Made' });
    const bySuper = await createTestAccount({ name: 'Old Super Made' });
    const noTrace = await createTestAccount({ name: 'Old No Trace' });
    const already = await createTestAccount({ name: 'Old Already' });
    const accounts = db.collection('accounts');
    await accounts.updateMany(
      {
        _id: {
          $in: [signedUp, byStaff, bySuper, noTrace].map((a) => a.account._id),
        },
      },
      { $unset: { createdBy: '' } },
    );
    await accounts.updateOne(
      { _id: already.account._id },
      { $set: { createdBy: { kind: 'self', userId: null, email: 'kept@example.com' } } },
    );
    const trail = (accountId: Types.ObjectId, action: string, actorId: Types.ObjectId) => ({
      accountId,
      actor: { type: 'user', id: actorId, impersonatorId: null, platform: false },
      action,
      target: { type: 'account', id: accountId.toString() },
      meta: null,
      ip: null,
      at: new Date(),
    });
    await AuditLogModel.collection.insertMany([
      trail(signedUp.account._id, 'account.signed_up', signedOwner.user._id),
      trail(byStaff.account._id, 'account.created', staffUser.user._id),
      trail(bySuper.account._id, 'account.created', superadmin.user._id),
    ]);

    await migration.up(db);
    await migration.up(db);
    const by = async (a: TestAccount) =>
      (await accounts.findOne({ _id: a.account._id }))?.createdBy as Record<string, unknown>;
    expect(await by(signedUp)).toMatchObject({ kind: 'self', email: signedOwner.user.email });
    expect(await by(byStaff)).toMatchObject({ kind: 'staff', email: staffUser.user.email });
    expect(await by(bySuper)).toMatchObject({ kind: 'superadmin', email: superadmin.user.email });
    expect(await by(noTrace)).toMatchObject({ kind: 'unknown', email: null });
    expect(await by(already)).toMatchObject({ email: 'kept@example.com' });
    const row = (await call(superadmin.token).get('/accounts').query({ search: 'Old No Trace' }))
      .body.data[0];
    expect(row.createdBy).toBeNull();
    expect(
      await accounts.countDocuments({ isPlatform: true, 'createdBy.kind': { $exists: true } }),
    ).toBe(0);
  });
});
