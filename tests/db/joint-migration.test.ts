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
  it('defaults every existing credit line to via null (status untouched), idempotent, reversible', async () => {
    const migration = MIGRATIONS.find((item) => item.name === '0034-joint-credit-line');
    if (!migration) throw new Error('0034 migration missing');
    expect(MIGRATIONS.at(-1)).toBe(migration);
    const channels = db().collection('whatsappChannels');
    const attached = new Types.ObjectId();
    const managed = new Types.ObjectId();
    await channels.insertMany([
      {
        _id: attached,
        creditLine: { status: 'attached', allocationConfigId: 'a1', error: null, at: new Date() },
      },
      { _id: managed, creditLine: { status: 'partner_active' } },
    ]);
    await migration.up(db());
    await migration.up(db());
    const rows = await channels.find({ _id: { $in: [attached, managed] } }).toArray();
    for (const row of rows) {
      expect(row.creditLine).toMatchObject({
        via: null,
        relayedAt: null,
        sharedAt: null,
        suspendedAt: null,
        suspendedBy: null,
        suspendReason: null,
        attempts: 0,
      });
    }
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
