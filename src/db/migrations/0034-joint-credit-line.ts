import type { Migration } from '../migrate';

/**
 * JS: Pinnacle Joint Solution credit line. Defaults only — every existing channel gets
 * `creditLine.via: null` (and empty JS fields), so numbers onboarded before keep working
 * exactly as before. Adds the share-job index and the `whatsappJointUsage` collection.
 * Additive and idempotent.
 */
export const jointCreditLineMigration: Migration = {
  name: '0034-joint-credit-line',
  up: async (db) => {
    const channels = db.collection('whatsappChannels');
    await channels.updateMany(
      { creditLine: { $type: 'object' }, 'creditLine.via': { $exists: false } },
      {
        $set: {
          'creditLine.via': null,
          'creditLine.relayedAt': null,
          'creditLine.sharedAt': null,
          'creditLine.suspendedAt': null,
          'creditLine.suspendedBy': null,
          'creditLine.suspendReason': null,
          'creditLine.attempts': 0,
        },
      },
    );
    await channels.createIndex(
      { 'creditLine.status': 1, 'creditLine.relayedAt': 1 },
      {
        name: 'creditLine.joint',
        partialFilterExpression: { 'creditLine.via': 'pinnacle_joint' },
      },
    );
    await db.collection('whatsappJointUsage').createIndexes([
      {
        key: { accountId: 1, wabaId: 1, day: 1, category: 1 },
        name: 'accountId_1_wabaId_1_day_1_category_1',
        unique: true,
      },
      { key: { day: -1 }, name: 'day_-1' },
    ]);
  },
  down: async (db) => {
    const channels = db.collection('whatsappChannels');
    try {
      await channels.dropIndex('creditLine.joint');
    } catch {
      // not there
    }
    await channels.updateMany(
      {},
      {
        $unset: {
          'creditLine.via': '',
          'creditLine.relayedAt': '',
          'creditLine.sharedAt': '',
          'creditLine.suspendedAt': '',
          'creditLine.suspendedBy': '',
          'creditLine.suspendReason': '',
          'creditLine.attempts': '',
        },
      },
    );
    await db.dropCollection('whatsappJointUsage').catch(() => undefined);
  },
};
