import type { Request } from 'express';
import { Types } from 'mongoose';
import type { z } from 'zod';

import { notifyUser } from '../../core/realtime/notify';
import { AccountModel } from '../../db/models/account.model';
import { UserModel, type UserDoc } from '../../db/models/user.model';
import { requireAuth } from '../../shared/auth/auth-context';
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors/app-error';
import { maskEmail } from '../../shared/utils/mask';
import type { AuditAction } from '../audit/audit-actions';
import { recordAudit } from '../audit/audit.service';
import { hashPassword, validatePasswordPolicy } from '../auth/password';
import { revokeAllForUser } from '../auth/refresh.service';
import { syncSystemRoles } from '../rbac/roles.service';

import type { AddPlatformMemberBody, UpdatePlatformMemberBody } from './platform-team.schema';

/**
 * Platform team (superadmin → Admin → Platform team). A member is a user of the platform account
 * with `platformRole: 'staff'` and the least tenant role (`viewer`): Admin → Accounts only.
 * Superadmins are listed but never changed here (they are made with `npm run superadmin:create`).
 */

export interface PlatformMember {
  id: string;
  name: string;
  email: string;
  platformRole: 'superadmin' | 'staff';
  status: 'active' | 'disabled';
  lastLoginAt: string | null;
  accountsCreated: number;
  createdAt: string;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

const toMember = (u: UserDoc, accountsCreated: number): PlatformMember => ({
  id: u._id.toString(),
  name: u.name,
  email: u.email,
  platformRole: u.platformRole === 'superadmin' ? 'superadmin' : 'staff',
  status: u.status === 'disabled' ? 'disabled' : 'active',
  lastLoginAt: iso(u.lastLoginAt),
  accountsCreated,
  createdAt: u.createdAt.toISOString(),
});

const audit = async (
  req: Request,
  action: AuditAction,
  target: UserDoc,
  meta: Record<string, unknown> = {},
) => {
  const auth = requireAuth(req);
  await recordAudit({
    accountId: target.accountId,
    actor: { type: 'user', id: auth.userId ?? null, platform: true },
    action,
    target: { type: 'user', id: target._id.toString() },
    meta: { email: maskEmail(target.email), ...meta },
    ip: req.ip ?? null,
  });
};

/** The platform account = the signed-in superadmin's own account. */
const platformAccountId = (req: Request): Types.ObjectId => {
  const auth = requireAuth(req);
  if (!auth.account.isPlatform) throw new NotFoundError();
  return new Types.ObjectId(auth.accountId);
};

const countCreated = async (ids: Types.ObjectId[]) => {
  const rows = await AccountModel.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { 'createdBy.userId': { $in: ids } } },
    { $group: { _id: '$createdBy.userId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id.toString(), r.n]));
};

/** Superadmins first, then the team (newest first). */
export const listPlatformTeam = async (req: Request): Promise<PlatformMember[]> => {
  const users = await UserModel.find({
    accountId: platformAccountId(req),
    platformRole: { $in: ['superadmin', 'staff'] },
  })
    .sort({ createdAt: -1, _id: -1 })
    .lean<UserDoc[]>();
  const created = await countCreated(users.map((u) => u._id));
  return users
    .map((u) => toMember(u, created.get(u._id.toString()) ?? 0))
    .sort(
      (a, b) => Number(b.platformRole === 'superadmin') - Number(a.platformRole === 'superadmin'),
    );
};

/** A team member (never a superadmin) of the platform account — 404 otherwise. */
const findStaff = async (req: Request, id: string): Promise<UserDoc> => {
  const user = await UserModel.findOne({
    _id: new Types.ObjectId(id),
    accountId: platformAccountId(req),
    platformRole: 'staff',
  }).lean<UserDoc>();
  if (!user) throw new NotFoundError();
  return user;
};

const passwordIssues = (password: string, user: { email: string; name: string }) =>
  validatePasswordPolicy(password, user, 'body.password');

const endSessions = async (user: UserDoc, reason: 'disabled' | 'removed' | 'password_changed') => {
  await revokeAllForUser(user._id, reason);
  notifyUser(
    user.accountId.toString(),
    user._id.toString(),
    'session.revoked',
    { reason },
    {
      close: true,
    },
  );
};

/** Adds a member who can sign in at once with this password (no e-mail is sent). */
export const addPlatformMember = async (
  req: Request,
  body: z.infer<typeof AddPlatformMemberBody>,
): Promise<PlatformMember> => {
  const email = body.email.trim().toLowerCase();
  const issues = passwordIssues(body.password, { email, name: body.name });
  if (issues.length) throw new ValidationError(issues);
  if (await UserModel.exists({ email })) throw new AppError('AUTH_EMAIL_TAKEN');
  const accountId = platformAccountId(req);
  const roles = await syncSystemRoles(accountId);
  const now = new Date();
  let user: UserDoc;
  try {
    const made = await UserModel.create({
      accountId,
      roleId: roles.viewer,
      name: body.name,
      email,
      passwordHash: await hashPassword(body.password),
      passwordChangedAt: now,
      status: 'active',
      emailVerifiedAt: now,
      platformRole: 'staff',
    });
    user = made.toObject({ transform: false });
  } catch (err) {
    // two adds with one e-mail at the same moment: the unique index decides
    if ((err as { code?: number }).code === 11000) throw new AppError('AUTH_EMAIL_TAKEN');
    throw err;
  }
  await audit(req, 'platform.team_member_added', user);
  return toMember(user, 0);
};

/** Renames, disables (sessions end at once) or enables a member. */
export const updatePlatformMember = async (
  req: Request,
  id: string,
  body: z.infer<typeof UpdatePlatformMemberBody>,
): Promise<PlatformMember> => {
  const target = await findStaff(req, id);
  const $set: Record<string, unknown> = {};
  if (body.name !== undefined && body.name !== target.name) $set.name = body.name;
  const disabling = body.status === 'disabled' && target.status !== 'disabled';
  const enabling = body.status === 'active' && target.status === 'disabled';
  if (disabling || enabling) $set.status = body.status;
  if (Object.keys($set).length) {
    await UserModel.updateOne(
      { _id: target._id },
      { $set, ...(disabling ? { $inc: { tokenVersion: 1 } } : {}) },
    );
    if (disabling) await endSessions(target, 'disabled');
    await audit(req, 'platform.team_member_updated', target, {
      fields: Object.keys($set).sort(),
      ...(body.status && (disabling || enabling) ? { status: body.status } : {}),
    });
  }
  const fresh = await UserModel.findById(target._id).lean<UserDoc>();
  if (!fresh) throw new NotFoundError();
  return toMember(fresh, (await countCreated([fresh._id])).get(fresh._id.toString()) ?? 0);
};

/** Sets a new password; the member's sessions end. */
export const setPlatformMemberPassword = async (
  req: Request,
  id: string,
  password: string,
): Promise<void> => {
  const target = await findStaff(req, id);
  const issues = passwordIssues(password, { email: target.email, name: target.name });
  if (issues.length) throw new ValidationError(issues);
  await UserModel.updateOne(
    { _id: target._id },
    {
      $set: { passwordHash: await hashPassword(password), passwordChangedAt: new Date() },
      $inc: { tokenVersion: 1 },
    },
  );
  await endSessions(target, 'password_changed');
  await audit(req, 'platform.team_member_password_reset', target);
};

/**
 * Removes a member (soft delete — the e-mail can be added again). Accounts they made keep
 * showing their e-mail under Created by.
 */
export const removePlatformMember = async (req: Request, id: string): Promise<void> => {
  const auth = requireAuth(req);
  const target = await findStaff(req, id);
  if (auth.userId === target._id.toString()) {
    throw new ConflictError('CONFLICT_INVALID_STATE', 'You cannot remove yourself.');
  }
  await UserModel.updateOne(
    { _id: target._id },
    { $set: { deletedAt: new Date(), invite: null }, $inc: { tokenVersion: 1 } },
  );
  await endSessions(target, 'removed');
  await audit(req, 'platform.team_member_removed', target);
};
