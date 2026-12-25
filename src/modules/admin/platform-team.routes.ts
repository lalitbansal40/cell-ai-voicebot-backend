import { Router, type RequestHandler } from 'express';

import { created, noContent, ok } from '../../shared/http/envelope';
import { createRateLimiter } from '../../shared/middlewares/rate-limit';
import { handle } from '../../shared/middlewares/validate';

import {
  AddPlatformMemberBody,
  PlatformMemberParams,
  PlatformMemberPasswordBody,
  UpdatePlatformMemberBody,
} from './platform-team.schema';
import {
  addPlatformMember,
  listPlatformTeam,
  removePlatformMember,
  setPlatformMemberPassword,
  updatePlatformMember,
} from './platform-team.service';

/**
 * `/api/v1/admin/platform-team` — mounted inside the admin router after
 * `requirePlatformAdmin()`: superadmins only. Changes need a fresh two-step code (when on).
 */
export const createPlatformTeamRouter = ({ fresh }: { fresh: RequestHandler }): Router => {
  const router = Router();
  const writeLimit = createRateLimiter({ windowMs: 60 * 60 * 1000, limit: 60 });
  router.get('/platform-team', async (req, res) => {
    ok(res, await listPlatformTeam(req));
  });
  router.post(
    '/platform-team',
    writeLimit,
    fresh,
    ...handle({ body: AddPlatformMemberBody }, async ({ body, req, res }) => {
      created(res, await addPlatformMember(req, body));
    }),
  );
  router.patch(
    '/platform-team/:id',
    writeLimit,
    fresh,
    ...handle(
      { params: PlatformMemberParams, body: UpdatePlatformMemberBody },
      async ({ params, body, req, res }) => {
        ok(res, await updatePlatformMember(req, params.id, body));
      },
    ),
  );
  router.post(
    '/platform-team/:id/password',
    writeLimit,
    fresh,
    ...handle(
      { params: PlatformMemberParams, body: PlatformMemberPasswordBody },
      async ({ params, body, req, res }) => {
        await setPlatformMemberPassword(req, params.id, body.password);
        noContent(res);
      },
    ),
  );
  router.delete(
    '/platform-team/:id',
    writeLimit,
    fresh,
    ...handle({ params: PlatformMemberParams }, async ({ params, req, res }) => {
      await removePlatformMember(req, params.id);
      noContent(res);
    }),
  );
  return router;
};
