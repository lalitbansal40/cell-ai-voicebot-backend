import { Router } from 'express';
import { Types } from 'mongoose';

import { WhatsAppChannelModel } from '../../db/models/whatsapp-channel.model';
import { AppError, NotFoundError } from '../../shared/errors/app-error';
import { created, ok } from '../../shared/http/envelope';
import { blockWhenImpersonating } from '../../shared/middlewares/require-permission';
import { handle } from '../../shared/middlewares/validate';
import { BusinessProfilePatchBody } from '../inbox/inbox.schema';
import { updateAccountWhatsAppBilling } from '../whatsapp-billing/admin.service';
import { jointUsageReport } from '../whatsapp-billing/joint-usage';
import { CallingDiagnoseBody } from '../whatsapp-calling/calling-api.schema';
import { listMetaCallErrors, createCallingDiagnose } from '../whatsapp-calling/diagnose.service';

import { partnerApiInfo, revealPartnerKey, tryPartnerApi } from './partner-api.service';
import {
  addManagedNumber,
  adminDeleteChannel,
  adminDisconnect,
  adminGetBusinessProfile,
  adminRenameChannel,
  adminUpdateBusinessProfile,
  confirmCreditLine,
  fixChannelWebhook,
  listEvents,
  manualConnect,
  replaceManagedKey,
  replayEvent,
  resetManagedWebhook,
  setManagedCreditLine,
  type WhatsAppAdminDeps,
  updateWhatsAppSolutionId,
  whatsappStatus,
  checkChannelMetaCalling,
  disableChannelMetaCalling,
  enableChannelMetaCalling,
  platformActor,
  accountOfManagedChannel,
  partnerActorOf,
  getJointSolution,
  updateJointSolution,
  shareJointCreditLine,
  disableJointCreditLine,
  enableJointCreditLine,
} from './whatsapp-admin.service';
import {
  AdminDisconnectBody,
  ChannelParams,
  ConfirmCreditLineBody,
  EventParams,
  ListEventsQuery,
  ManagedCreditLineBody,
  ManagedKeyBody,
  ManagedNumberBody,
  ManualConnectBody,
  WhatsAppBillingBody,
  WhatsAppSolutionIdBody,
  MetaCallingBody,
  MetaCallingOffBody,
  ListMetaCallErrorsQuery,
  PartnerKeyRevealBody,
  PartnerTryBody,
  RenameChannelBody,
  JointSolutionBody,
  JointDisableBody,
  JointUsageQuery,
} from './whatsapp.schema';

/**
 * Superadmin WhatsApp tools, mounted inside `/api/v1/admin` (already behind
 * `requirePlatformAdmin`). Actions on Meta need the WhatsApp runtime — without it
 * (WhatsApp off) they answer 503 `WHATSAPP_NOT_CONFIGURED`.
 */
export const createWhatsAppAdminRouter = ({
  whatsapp,
}: {
  whatsapp?: WhatsAppAdminDeps | undefined;
}): Router => {
  const router = Router();
  const need = (): WhatsAppAdminDeps => {
    if (!whatsapp?.ctx.env.WHATSAPP_ENABLED) throw new AppError('WHATSAPP_NOT_CONFIGURED');
    return whatsapp;
  };

  router.get('/whatsapp/status', async (_req, res) => {
    ok(res, await whatsappStatus(need().ctx.env));
  });
  router.get(
    '/whatsapp/meta-call-errors',
    ...handle({ query: ListMetaCallErrorsQuery }, async ({ query, res }) => {
      ok(res, await listMetaCallErrors(query));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/calling/diagnose',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: CallingDiagnoseBody },
      async ({ params, body, req, res }) => {
        const deps = need();
        const channel = await WhatsAppChannelModel.findById(params.id)
          .select({ accountId: 1 })
          .lean();
        if (!channel) throw new NotFoundError('WhatsApp number not found');
        const diagnose = createCallingDiagnose(deps.ctx, (id) => deps.service.getChannelToken(id));
        ok(res, await diagnose.diagnose(channel.accountId, params.id, platformActor(req), body));
      },
    ),
  );
  router.patch(
    '/whatsapp/solution-id',
    blockWhenImpersonating(),
    ...handle({ body: WhatsAppSolutionIdBody }, async ({ body, req, res }) => {
      ok(res, await updateWhatsAppSolutionId(req, body.solutionId));
    }),
  );
  router.get(
    '/whatsapp/events',
    ...handle({ query: ListEventsQuery }, async ({ query, res }) => {
      ok(res, await listEvents(query));
    }),
  );
  router.post(
    '/whatsapp/events/:id/replay',
    ...handle({ params: EventParams }, async ({ params, req, res }) => {
      ok(res, await replayEvent(req, need(), params.id));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/disconnect',
    ...handle(
      { params: ChannelParams, body: AdminDisconnectBody },
      async ({ params, body, req, res }) => {
        ok(res, await adminDisconnect(req, need(), params.id, body.reason));
      },
    ),
  );
  // superadmin: edit / delete any number (never while impersonating)
  router.patch(
    '/whatsapp/channels/:id',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: RenameChannelBody },
      async ({ params, body, req, res }) => {
        ok(res, await adminRenameChannel(req, need(), params.id, body.label));
      },
    ),
  );
  router.delete(
    '/whatsapp/channels/:id',
    blockWhenImpersonating(),
    ...handle({ params: ChannelParams }, async ({ params, req, res }) => {
      ok(res, await adminDeleteChannel(req, need(), params.id));
    }),
  );
  router.get(
    '/whatsapp/channels/:id/profile',
    ...handle({ params: ChannelParams }, async ({ params, res }) => {
      ok(res, await adminGetBusinessProfile(need(), params.id));
    }),
  );
  router.patch(
    '/whatsapp/channels/:id/profile',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: BusinessProfilePatchBody },
      async ({ params, body, req, res }) => {
        ok(res, await adminUpdateBusinessProfile(req, need(), params.id, body));
      },
    ),
  );
  router.patch(
    '/accounts/:id/whatsapp-billing',
    ...handle(
      { params: ChannelParams, body: WhatsAppBillingBody },
      async ({ params, body, req, res }) => {
        ok(res, await updateAccountWhatsAppBilling(req, params.id, body));
      },
    ),
  );
  router.post(
    '/accounts/:id/whatsapp/manual-connect',
    ...handle(
      { params: ChannelParams, body: ManualConnectBody },
      async ({ params, body, req, res }) => {
        ok(res, await manualConnect(req, need(), params.id, body));
      },
    ),
  );
  // PN: managed numbers over the Pinnacle partner API (superadmin, never while impersonating)
  const needPinnacle = (): WhatsAppAdminDeps => {
    const deps = need();
    if (!deps.ctx.env.PINNACLE_ENABLED || !deps.ctx.pinnacle) {
      throw new AppError('WA_PROVIDER_NOT_CONFIGURED');
    }
    return deps;
  };
  router.post(
    '/accounts/:id/whatsapp/managed-numbers',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: ManagedNumberBody },
      async ({ params, body, req, res }) => {
        created(res, await addManagedNumber(req, needPinnacle(), params.id, body));
      },
    ),
  );
  router.post(
    '/whatsapp/channels/:id/managed/api-key',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: ManagedKeyBody },
      async ({ params, body, req, res }) => {
        ok(res, await replaceManagedKey(req, needPinnacle(), params.id, body.apiKey));
      },
    ),
  );
  // PIN: the Pinnacle partner API reference of an account (superadmins)
  router.get(
    '/accounts/:id/partner-api',
    ...handle({ params: ChannelParams }, async ({ params, res }) => {
      if (!Types.ObjectId.isValid(params.id)) throw new NotFoundError('Account not found');
      ok(res, await partnerApiInfo(need().ctx, new Types.ObjectId(params.id)));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/partner-api/reveal',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: PartnerKeyRevealBody },
      async ({ params, body, req, res }) => {
        res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache');
        ok(
          res,
          await revealPartnerKey(
            need().ctx,
            await accountOfManagedChannel(params.id),
            params.id,
            partnerActorOf(req),
            body,
          ),
        );
      },
    ),
  );
  router.post(
    '/whatsapp/channels/:id/partner-api/try',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: PartnerTryBody },
      async ({ params, body, req, res }) => {
        ok(
          res,
          await tryPartnerApi(
            need().ctx,
            await accountOfManagedChannel(params.id),
            params.id,
            partnerActorOf(req),
            body,
          ),
        );
      },
    ),
  );
  // PMC: calls of a managed number over Meta Graph (any account; a System User token allowed)
  router.post(
    '/whatsapp/channels/:id/meta-calling',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: MetaCallingBody },
      async ({ params, body, req, res }) => {
        ok(res, await enableChannelMetaCalling(req, need(), params.id, body));
      },
    ),
  );
  router.delete(
    '/whatsapp/channels/:id/meta-calling',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: MetaCallingOffBody },
      async ({ params, body, req, res }) => {
        ok(res, await disableChannelMetaCalling(req, need(), params.id, body));
      },
    ),
  );
  router.post(
    '/whatsapp/channels/:id/meta-calling/check',
    blockWhenImpersonating(),
    ...handle({ params: ChannelParams }, async ({ params, req, res }) => {
      ok(res, await checkChannelMetaCalling(req, need(), params.id));
    }),
  );
  // SAC-T4: Webhook check / Fix for a Meta number of any account
  router.post(
    '/whatsapp/channels/:id/webhook/fix',
    blockWhenImpersonating(),
    ...handle({ params: ChannelParams }, async ({ params, req, res }) => {
      ok(res, await fixChannelWebhook(req, need(), params.id));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/managed/webhook',
    blockWhenImpersonating(),
    ...handle({ params: ChannelParams }, async ({ params, req, res }) => {
      ok(res, await resetManagedWebhook(req, needPinnacle(), params.id));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/managed/credit-line',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: ManagedCreditLineBody },
      async ({ params, body, req, res }) => {
        ok(res, await setManagedCreditLine(req, needPinnacle(), params.id, body.status));
      },
    ),
  );
  router.post(
    '/whatsapp/channels/:id/credit-line/confirm',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: ConfirmCreditLineBody },
      async ({ params, body, req, res }) => {
        ok(res, await confirmCreditLine(req, need(), params.id, body.confirmed));
      },
    ),
  );
  // JS: Pinnacle Joint Solution credit line (settings, per number share / pause / resume, usage)
  router.get('/whatsapp/joint-solution', async (_req, res) => {
    ok(res, await getJointSolution(need()));
  });
  router.put(
    '/whatsapp/joint-solution',
    blockWhenImpersonating(),
    ...handle({ body: JointSolutionBody }, async ({ body, req, res }) => {
      ok(res, await updateJointSolution(req, need(), body));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/joint-credit-line/share',
    blockWhenImpersonating(),
    ...handle({ params: ChannelParams }, async ({ params, req, res }) => {
      ok(res, await shareJointCreditLine(req, need(), params.id));
    }),
  );
  router.post(
    '/whatsapp/channels/:id/joint-credit-line/disable',
    blockWhenImpersonating(),
    ...handle(
      { params: ChannelParams, body: JointDisableBody },
      async ({ params, body, req, res }) => {
        ok(res, await disableJointCreditLine(req, need(), params.id, body.reason));
      },
    ),
  );
  router.post(
    '/whatsapp/channels/:id/joint-credit-line/enable',
    blockWhenImpersonating(),
    ...handle({ params: ChannelParams }, async ({ params, req, res }) => {
      ok(res, await enableJointCreditLine(req, need(), params.id));
    }),
  );
  router.get(
    '/whatsapp/joint-usage',
    ...handle({ query: JointUsageQuery }, async ({ query, res }) => {
      ok(res, await jointUsageReport(query));
    }),
  );
  return router;
};
