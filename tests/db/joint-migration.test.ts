import mongoose, { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';

import { MIGRATIONS } from '../../src/db/migrations';
import { useTestDb } from '../helpers/db';

useTestDb();
const db = () => {
  const handle = mongoose.connection.db;
  if (!handle) throw new Error('no db');
  return handle;
};

describe('0034-joint-credit-line', () => {
  it('stamps every existing non-Pinnacle row platform_meta (customer-pays too; managed null), idempotent, reversible', async () => {
    const migration = MIGRATIONS.find((item) => item.name === '0034-joint-credit-line');
    if (!migration) throw new Error('0034 migration missing');
    expect(MIGRATIONS.at(-1)).toBe(migration);
    const channels = db().collection('whatsappChannels');
    const attached = new Types.ObjectId();
    const failedBsp = new Types.ObjectId();
    const managed = new Types.ObjectId();
    const customer = new Types.ObjectId();
    await channels.insertMany([
      {
        _id: attached,
        provider: 'meta',
        metaPayer: 'platform',
        creditLine: { status: 'attached', allocationConfigId: 'a1', error: null, at: new Date() },
      },
      {
        _id: failedBsp,
        provider: 'meta',
        metaPayer: 'platform',
        creditLine: { status: 'failed', allocationConfigId: null, error: 'x', at: null },
      },
      {
        _id: managed,
        provider: 'pinnacle',
        metaPayer: 'platform',
        creditLine: { status: 'partner_active' },
      },
      {
        _id: customer,
        provider: 'meta',
        metaPayer: 'customer',
        creditLine: { status: 'not_needed' },
      },
    ]);
    await migration.up(db());
    await migration.up(db());
    const rows = await channels
      .find({ _id: { $in: [attached, failedBsp, managed, customer] } })
      .toArray();
    for (const row of rows) {
      expect(row.creditLine).toMatchObject({
        relayedAt: null,
        sharedAt: null,
        suspendedAt: null,
        suspendedBy: null,
        suspendReason: null,
        attempts: 0,
      });
    }
    const viaOf = (id: Types.ObjectId) =>
      (rows.find((r) => r._id.equals(id))?.creditLine as { via?: unknown }).via;
    expect(viaOf(attached)).toBe('platform_meta');
    expect(viaOf(failedBsp)).toBe('platform_meta');
    expect(viaOf(managed)).toBeNull();
    // a later switch to platform-pays must never send it down the joint path
    expect(viaOf(customer)).toBe('platform_meta');
    expect(rows.find((r) => r._id.equals(attached))?.creditLine).toMatchObject({
      status: 'attached',
      allocationConfigId: 'a1',
    });
    expect(rows.find((r) => r._id.equals(managed))?.creditLine.status).toBe('partner_active');
    expect((await channels.indexes()).some((i) => i.name === 'creditLine.joint')).toBe(true);
    const usage = await db().collection('whatsappJointUsage').indexes();
    expect(usage.find((i) => i.name === 'accountId_1_wabaId_1_day_1_category_1')?.unique).toBe(
      true,
    );
    await migration.down(db());
    expect((await channels.findOne({ _id: attached }))?.creditLine).toEqual({
      status: 'attached',
      allocationConfigId: 'a1',
      error: null,
      at: expect.any(Date) as Date,
    });
    expect(await db().listCollections({ name: 'whatsappJointUsage' }).toArray()).toHaveLength(0);
  });
});
