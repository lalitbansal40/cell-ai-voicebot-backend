import type { RequestHandler } from 'express';

import { AccountModel } from '../../db/models/account.model';
import { RoleModel } from '../../db/models/role.model';
import { UserModel } from '../../db/models/user.model';
import { verifyAccessToken } from '../../modules/auth/tokens';
import { platformPermissionsOf } from '../../modules/rbac/permissions';
import { AppError, UnauthenticatedError } from '../errors/app-error';

import { apiKeyContext, isApiKeyRequest, resolveApiKey } from './api-key-auth';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `Authorization: Bearer <token>` → the token, else undefined. */
export const bearerToken = (header: string | undefined): string | undefined => {
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/.exec(header ?? '');
  return match?.[1];
};

/**
 * Dashboard auth (ADR 0009): verifies the access JWT, then loads the user,
 * role and account on every request so disabling a user, changing a role or
 * suspending an account takes effect immediately. Sets `req.auth`.
 *
 * `apiKeys: true` (routers with public-API routes, ADR 0045): a request with
 * `X-API-Key` and no session is authenticated by the key instead — with no
 * permissions, so only routes guarded by `access({ scope })` let it through.
 */
const guard = (handler: RequestHandler): RequestHandler =>
  Object.assign(handler, { isAuthGuard: true });

export const authenticate = (
  options: { apiKeys?: boolean; allowSuspended?: boolean } = {},
): RequestHandler =>
  guard(async (req, _res, next) => {
    if (options.apiKeys && isApiKeyRequest(req)) {
      const key = await resolveApiKey(req);
      req.auth = apiKeyContext(key);
      req.log = req.log.child({ accountId: key.accountId, apiKeyId: key.id });
      next();
      return;
    }
    const token = bearerToken(req.get('authorization'));
    if (!token) throw new UnauthenticatedError();
    const claims = await verifyAccessToken(token);

    const user = await UserModel.findById(claims.sub)
      .select({
        accountId: 1,
        roleId: 1,
        status: 1,
        tokenVersion: 1,
        platformRole: 1,
      })
      .lean();
    if (!user || user.accountId.toString() !== claims.acc) throw new UnauthenticatedError();
    if (user.tokenVersion !== claims.tv) throw new UnauthenticatedError();
    if (user.status === 'disabled') throw new AppError('AUTH_USER_DISABLED');
    if (user.status !== 'active') throw new UnauthenticatedError();

    const [role, account] = await Promise.all([
      RoleModel.findOne({ _id: user.roleId, accountId: user.accountId })
        .select({ key: 1, permissions: 1 })
        .lean(),
      AccountModel.findById(user.accountId)
        .select({ status: 1, timezone: 1, isPlatform: 1 })
        .lean(),
    ]);
    if (!role || !account) throw new UnauthenticatedError();

    const platformRole = claims.imp ? null : (user.platformRole ?? null);
    const superadmin = platformRole === 'superadmin';
    if (account.status === 'deleted') throw new UnauthenticatedError();
    if (
      account.status === 'suspended' &&
      !superadmin &&
      !READ_METHODS.has(req.method) &&
      !options.allowSuspended
    ) {
      throw new AppError('AUTH_ACCOUNT_SUSPENDED');
    }

    const permissions = new Set<string>(role.permissions);
    for (const p of platformPermissionsOf(platformRole)) permissions.add(p);

    req.auth = {
      kind: 'user',
      accountId: claims.acc,
      userId: claims.sub,
      roleId: role._id.toString(),
      roleKey: role.key,
      permissions,
      ...(platformRole ? { platformRole } : {}),
      ...(claims.imp
        ? {
            impersonatorId: claims.imp,
            impersonationMode: claims.imm ?? ('view' as const),
            impersonatorKind: claims.imk ?? ('superadmin' as const),
            ...(claims.ims ? { impersonationStartedAt: new Date(claims.ims * 1000) } : {}),
          }
        : {}),
      sessionId: claims.sid,
      tokenVersion: user.tokenVersion,
      ...(claims.exp ? { tokenExpiresAt: new Date(claims.exp * 1000) } : {}),
      account: {
        id: account._id.toString(),
        status: account.status,
        timezone: account.timezone,
        isPlatform: account.isPlatform,
      },
    };
    req.log = req.log.child({ accountId: claims.acc, userId: claims.sub });
    next();
  });
