import mongoose, { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';

import { migrateDown, migrateUp } from '../../src/db/migrate';
import { MIGRATIONS } from '../../src/db/migrations';
import { AccountModel } from '../../src/db/models/account.model';
import { RoleModel } from '../../src/db/models/role.model';
import { UserModel } from '../../src/db/models/user.model';
import { createLogger } from '../../src/shared/logger';
import { useTestDb } from '../helpers/db';

useTestDb();

const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
const db = () => {
  const handle = mongoose.connection.db;
  if (!handle) throw new Error('no db');
  return handle;
};

describe('phase 2 migrations', () => {
  it('registers 0002 and 0003 after the baseline', () => {
    expect(MIGRATIONS.map((m) => m.name).slice(0, 3)).toEqual([
      '0001-baseline',
      '0002-platform-account',
      '0003-sync-system-roles',
    ]);
  });

  it('creates the platform account and system roles for existing accounts, idempotently', async () => {
    const existing = await AccountModel.create({ name: 'Old Co', slug: 'old-co' });
    await migrateUp(db(), MIGRATIONS, logger);
    await migrateUp(db(), MIGRATIONS, logger);

    const platform = await AccountModel.findOne({ slug: 'platform' }).lean();
    expect(platform?.isPlatform).toBe(true);
    expect(await AccountModel.countDocuments({ slug: 'platform' })).toBe(1);
    expect(await RoleModel.countDocuments({ accountId: existing._id })).toBe(5);
    expect(await RoleModel.countDocuments({ accountId: platform?._id })).toBe(0);

    // 0003 re-run directly is idempotent too
    await MIGRATIONS[2]?.up(db());
    expect(await RoleModel.countDocuments({ accountId: existing._id })).toBe(5);
  });

  it('refuses to drop the platform account while superadmins exist', async () => {
    const platform = await AccountModel.findOne({ slug: 'platform' });
    if (!platform) throw new Error('platform missing');
    const admin = await UserModel.create({
      accountId: platform._id,
      roleId: new Types.ObjectId(),
      name: 'Root',
      email: 'root@platform.local',
      status: 'active',
      platformRole: 'superadmin',
    });
    await expect(MIGRATIONS[1]?.down(db())).rejects.toThrow('Platform account still has users');
    await UserModel.deleteOne({ _id: admin._id });
    await migrateDown(db(), MIGRATIONS, logger); // 0024 (WhatsApp call campaigns)
    await migrateDown(db(), MIGRATIONS, logger); // 0023 (Phase 19 continuation, recurring runs)
    await migrateDown(db(), MIGRATIONS, logger); // 0022 (Phase 19, WhatsApp campaigns)
    await migrateDown(db(), MIGRATIONS, logger); // 0021 (Phase 19, account kinds)
    await migrateDown(db(), MIGRATIONS, logger); // 0020 (Phase 18B, call permission runs)
    await migrateDown(db(), MIGRATIONS, logger); // 0019 (Phase 18, voice line + phone numbers)
    await migrateDown(db(), MIGRATIONS, logger); // 0018 (Phase 16, indexes + defaults)
    // down 0017 (Phase 15, key fields + indexes), 0016 (Phase 14, insights fields), 0015 (Phase 14, rollups only), 0014 (Phase 13, channel fields only), 0013 (Phase 12, no WhatsApp calls), 0012 (Phase 11, no WhatsApp charges), 0011 (Phase 10, no messages), 0010 (Phase 9, no connected numbers), 0009 (Phase 8, no campaigns), 0008 (Phase 7, no calls), 0007 (Phase 6, no flows), 0006 (Phase 5, no agents), 0005 (Phase 4, empty
    // ledger), 0004 and 0003 are flow / AI / role / wallet only, then 0002 removes the
    // platform account
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    // VAPI: 0025
    await migrateDown(db(), MIGRATIONS, logger);
    // Phase 20: 0026 (incoming phone calls)
    await migrateDown(db(), MIGRATIONS, logger);
    // CM: 0027 (call modes)
    await migrateDown(db(), MIGRATIONS, logger);
    // PN: 0028 (managed numbers over Pinnacle)
    await migrateDown(db(), MIGRATIONS, logger);
    // SAC: 0029 (webhook check), 0030 (incoming default), 0031 (scheduled calls)
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    // WCF: 0033 (Meta call errors), PMC: 0032 (calls of a managed number over Meta)
    await migrateDown(db(), MIGRATIONS, logger);
    await migrateDown(db(), MIGRATIONS, logger);
    // JS: 0034 (Pinnacle Joint Solution credit line)
    await migrateDown(db(), MIGRATIONS, logger);
    // platform team: 0035 (accounts.createdBy)
    await migrateDown(db(), MIGRATIONS, logger);
    expect(await AccountModel.countDocuments({ slug: 'platform' })).toBe(0);
  });
});
