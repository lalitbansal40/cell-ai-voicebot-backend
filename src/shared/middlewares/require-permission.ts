import type { RequestHandler } from 'express';

import type { Permission, PlatformPermission } from '../../modules/rbac/permissions';
import { requireAuth } from '../auth/auth-context';
import { AppError, ForbiddenError } from '../errors/app-error';

import { rememberRoute } from './access';

/**
 * Allows the request only if the caller has ALL the given permissions (403 AUTH_FORBIDDEN).
 * Dashboard sessions only — API keys reach a route through `access({ scope })`.
 */
export const requirePermission =
  (...perms: (Permission | PlatformPermission)[]): RequestHandler =>
  (req, res, next) => {
    const auth = requireAuth(req);
    if (auth.kind === 'api_key') {
      rememberRoute(req, res);
      throw new ForbiddenError();
    }
    if (!perms.every((p) => auth.permissions.has(p))) throw new ForbiddenError();
    next();
  };

/** Allows the request if the caller has AT LEAST ONE of the permissions (sessions only). */
export const requireAnyPermission =
  (...perms: (Permission | PlatformPermission)[]): RequestHandler =>
  (req, res, next) => {
    const auth = requireAuth(req);
    if (auth.kind === 'api_key') {
      rememberRoute(req, res);
      throw new ForbiddenError();
    }
    if (!perms.some((p) => auth.permissions.has(p))) throw new ForbiddenError();
    next();
  };

/** Platform superadmin only — never while impersonating. */
export const requirePlatformAdmin = (): RequestHandler => (req, _res, next) => {
  const auth = requireAuth(req);
  if (auth.platformRole !== 'superadmin' || auth.impersonatorId) throw new ForbiddenError();
  next();
};

/**
 * Platform superadmin OR platform team (`staff`) — never while impersonating. Only the Accounts
 * routes (list, add, view, login-as) use it; everything else stays `requirePlatformAdmin`.
 */
export const requirePlatformStaff = (): RequestHandler => (req, _res, next) => {
  const auth = requireAuth(req);
  if (auth.impersonatorId) throw new ForbiddenError();
  if (auth.platformRole !== 'superadmin' && auth.platformRole !== 'staff') {
    throw new ForbiddenError();
  }
  next();
};

/**
 * Changes refused while **viewing** as a user (login-as `view`). A login-as `act` session
 * (Phase 19) and a superadmin `full` session (SAC) may do them; sensitive ones use
 * `blockSensitiveWhenImpersonating`.
 */
export const blockWhenImpersonating = (): RequestHandler => (req, _res, next) => {
  if (req.auth?.impersonatorId && (req.auth.impersonationMode ?? 'view') === 'view') {
    throw new AppError('AUTH_IMPERSONATION_BLOCKED');
  }
  next();
};

/**
 * Phase 19: refused in login-as `view` and `act` — the owner's password, MFA and sessions, API
 * keys, ownership, account export / delete / erase, money and billing. SAC: a superadmin `full`
 * session passes (danger actions add `requireStepUp()`; top-ups refuse `full` themselves).
 */
export const blockSensitiveWhenImpersonating = (): RequestHandler => (req, _res, next) => {
  if (req.auth?.impersonatorId && req.auth.impersonationMode !== 'full') {
    throw new AppError('AUTH_IMPERSONATION_BLOCKED');
  }
  next();
};

/**
 * SAC D4: real money (a Razorpay top-up) never from a login-as session — `view` / `act` as
 * before, superadmin `full` gets `WALLET_TOPUP_IMPERSONATION` (Admin → Wallet → Adjust instead).
 */
export const blockTopupWhenImpersonating = (): RequestHandler => (req, _res, next) => {
  if (req.auth?.impersonatorId) {
    throw new AppError(
      req.auth.impersonationMode === 'full'
        ? 'WALLET_TOPUP_IMPERSONATION'
        : 'AUTH_IMPERSONATION_BLOCKED',
    );
  }
  next();
};
