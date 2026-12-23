import type { Migration } from '../migrate';

const JS_DEFAULTS = {
  'creditLine.relayedAt': null,
  'creditLine.sharedAt': null,
  'creditLine.suspendedAt': null,
  'creditLine.suspendedBy': null,
  'creditLine.suspendReason': null,
  'creditLine.attempts': 0,
};

/**
 * JS: Pinnacle Joint Solution credit line. Numbers onboarded before never move to the joint
 * path: every existing non-Pinnacle row — platform- or customer-paid, attached or not — is
 * stamped `creditLine.via: 'platform_meta'` (the BSP attach / admin confirm stays theirs,
 * even after a later payer switch). Managed (Pinnacle) rows get `via: null` (they never
 * reach the billing step's joint path). Only rows created afterwards (`via` null) may take
 * Pinnacle's line. Adds the share-job index and the `whatsappJointUsage` collection.
 * Additive and idempotent.
 */
export const jointCreditLineMigration: Migration = {
  name: '0034-joint-credit-line',
  up: async (db) => {
    const channels = db.collection('whatsappChannels');
    const fresh = { creditLine: { $type: 'object' }, 'creditLine.via': { $exists: false } };
    await channels.updateMany(
      { ...fresh, provider: { $ne: 'pinnacle' } },
      { $set: { 'creditLine.via': 'platform_meta', ...JS_DEFAULTS } },
    );
    await channels.updateMany(fresh, { $set: { 'creditLine.via': null, ...JS_DEFAULTS } });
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
