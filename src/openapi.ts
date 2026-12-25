import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';

import { getAppInfo } from './shared/app-info';
import { registry } from './shared/openapi/registry';

// Module schemas register their paths/components on import. Add every module
// with API routes here.
import './modules/account/account.schema';
import './modules/admin/admin-ai.schema';
import './modules/admin/admin-billing.schema';
import './modules/admin/admin.schema';
import './modules/admin/platform-team.schema';
import './modules/ai-agents/agents.schema';
import './modules/ai-agents/playground.schema';
import './modules/api-keys/api-keys.schema';
import './modules/audit/audit.schema';
import './modules/auth/auth.schema';
import './modules/billing/billing.schema';
import './modules/billing/invoices.schema';
import './modules/calls/calls.schema';
import './modules/campaigns/campaigns.schema';
import './modules/contact-exports/contact-exports.schema';
import './modules/contact-imports/contact-imports.schema';
import './modules/contact-lists/contact-lists.schema';
import './modules/contacts/bulk.schema';
import './modules/contacts/contacts.schema';
import './modules/custom-fields/custom-fields.schema';
import './modules/privacy/privacy.schema';
import './modules/compliance/compliance.schema';
import './modules/phone-numbers/phone-numbers.schema';
import './modules/auth/login-as.routes';
import './modules/auth/mfa.routes';
import './modules/dnd/dnd.schema';
import './modules/flow-audio/flow-audio.schema';
import './modules/flows/flows.schema';
import './modules/flows/simulator.schema';
import './modules/health/health.schema';
import './modules/inbox/inbox.openapi';
import './modules/insights/insights.schema';
import './modules/knowledge/knowledge.schema';
import './modules/mock-apis/mock.schema';
import './modules/notifications/notifications.schema';
import './modules/payments/webhooks.schema';
import './modules/post-call/rules.schema';
import './modules/public-api/messages.schema';
import './modules/public-api/resources.schema';
import './modules/rbac/rbac.schema';
import './modules/realtime-tickets/tickets.schema';
import './modules/record-exports/record-exports.schema';
import './modules/report-subscriptions/report-subscriptions.schema';
import './modules/reports/reports.schema';
import './modules/retention/retention.schema';
import './modules/segments/segments.schema';
import './modules/sheet-imports/sheet-imports.schema';
import './modules/system/system.schema';
import './modules/team/team.schema';
import './modules/resellers/resellers.schema';
import './modules/voice-api/voice-api.schema';
import './modules/sip-trunks/sip-trunks.schema';
import './modules/whatsapp-campaigns/campaigns.schema';
import './modules/templates/templates.openapi';
import './modules/wallet/topups.schema';
import './modules/wallet/wallet.schema';
import './modules/webhooks/endpoints.schema';
import './modules/whatsapp-billing/whatsapp-billing.openapi';
import './modules/whatsapp-calling/calling.openapi';
import './modules/whatsapp/whatsapp.openapi';

type OpenApiDocument = ReturnType<OpenApiGeneratorV31['generateDocument']>;

export const DEFAULT_SERVER_URL = 'http://localhost:5100';

/**
 * Builds the OpenAPI 3.1 document for the whole API (ADR 0029). The committed
 * file (`npm run gen:openapi`) uses the local server URL; the served copy
 * (`GET /api/v1/openapi.json`) uses `APP_URL`.
 */
export const buildOpenApiDocument = ({
  serverUrl = DEFAULT_SERVER_URL,
}: { serverUrl?: string } = {}): OpenApiDocument =>
  new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'NotifyNow API',
      version: getAppInfo().version,
      description:
        'Multi-tenant AI voice calling platform API. Conventions: docs/conventions/api.md.',
    },
    servers: [
      {
        url: serverUrl,
        description: serverUrl === DEFAULT_SERVER_URL ? 'Local development' : 'This server',
      },
    ],
  });
