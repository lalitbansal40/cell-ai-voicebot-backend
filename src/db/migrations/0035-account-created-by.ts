import type { Db, ObjectId } from 'mongodb';

import type { Migration } from '../migrate';

type Creator = {
  kind: 'self' | 'superadmin' | 'staff' | 'reseller' | 'unknown';
  userId: ObjectId | null;
  email: string | null;
};

const BATCH = 500;

/**
 * Platform team: `accounts.createdBy` (Admin → Accounts → Created by) for accounts made before.
 * Read from each account's own audit trail: `account.signed_up` → self (the owner's e-mail),
 * `account.created` → the superadmin / staff who did it, `reseller.customer_created` → that
 * reseller user. No trace (audit purged / seeded) → `unknown` (shown as —). Removed users are
 * read too (their e-mail is copied). Only rows without `createdBy`; idempotent, reversible.
 */
export const accountCreatedByMigration: Migration = {
  name: '0035-account-created-by',
  up: async (db) => {
    const accounts = db.collection('accounts');
    const filter = { isPlatform: { $ne: true }, createdBy: { $exists: false } };
    for (;;) {
      const batch = await accounts
        .find<{ _id: ObjectId; ownerId?: ObjectId | null }>(filter, {
          projection: { _id: 1, ownerId: 1 },
        })
        .limit(BATCH)
        .toArray();
      if (!batch.length) break;
      for (const account of batch) {
        const createdBy = await creatorFromAudit(db, account._id, account.ownerId ?? null);
        await accounts.updateOne(
          { _id: account._id, createdBy: { $exists: false } },
          { $set: { createdBy } },
        );
      }
    }
  },
  down: async (db) => {
    await db.collection('accounts').updateMany({}, { $unset: { createdBy: '' } });
  },
};

const creatorFromAudit = async (
  db: Db,
  accountId: ObjectId,
  ownerId: ObjectId | null,
): Promise<Creator> => {
  const entry = await db.collection('auditLogs').findOne(
    {
      accountId,
      action: { $in: ['account.signed_up', 'account.created', 'reseller.customer_created'] },
      'target.id': accountId.toString(),
    },
    { sort: { at: 1 }, projection: { action: 1, 'actor.id': 1 } },
  );
  const users = db.collection('users');
  const userOf = async (id: ObjectId | null | undefined) =>
    id ? await users.findOne({ _id: id }, { projection: { email: 1, platformRole: 1 } }) : null;
  if (!entry) {
    return { kind: 'unknown', userId: null, email: null };
  }
  const actorId = (entry.actor as { id?: ObjectId | null } | undefined)?.id ?? null;
  if (entry.action === 'account.signed_up') {
    const owner = await userOf(actorId ?? ownerId);
    return { kind: 'self', userId: owner?._id ?? null, email: (owner?.email as string) ?? null };
  }
  const actor = await userOf(actorId);
  const kind =
    entry.action === 'reseller.customer_created'
      ? 'reseller'
      : actor?.platformRole === 'staff'
        ? 'staff'
        : 'superadmin';
  return { kind, userId: actor?._id ?? null, email: (actor?.email as string) ?? null };
};
