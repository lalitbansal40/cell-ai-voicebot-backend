import { WHATSAPP_JOINT_LIMITS, WHATSAPP_LIMITS } from '../../config/limits';
import { META_EVENT_STATUSES } from '../../db/models/meta-webhook-event.model';
import { CREDIT_LINE_CURRENCIES } from '../../db/models/platform-settings.model';
import {
  META_CALLING_MODES,
  WA_CHANNEL_STATUSES,
  WA_MODES,
} from '../../db/models/whatsapp-channel.model';
import { z } from '../../shared/openapi/zod';
import { ObjectIdSchema } from '../../shared/validation/schemas';
import { INBOX_SIMULATOR_KINDS } from '../inbox/simulator-kinds';
import { TEMPLATE_SIMULATOR_KINDS } from '../templates/simulator-kinds';
import { CALLING_SIMULATOR_KINDS } from '../whatsapp-calling/simulator-kinds';

import { SIMULATOR_KINDS } from './simulator';

/** Meta ids are digits; the fake provider's ids start with `fake_`. */
const MetaId = z
  .string()
  .max(64)
  .regex(/^(\d+|fake_[a-z]+_[0-9a-f]{12})$/, 'Must be a Meta id')
  .openapi({ example: '106540352242922' });

export const ChannelParams = z.strictObject({ id: ObjectIdSchema });

/**
 * PMC: turn calls over Meta Graph on for a managed number — the Embedded Signup `code` for
 * the same WABA / number, or (platform team only) a System User access token.
 */
const MetaCallingModeField = z.enum(META_CALLING_MODES).optional().openapi({
  description:
    '`calls` (default) = calls over Meta Graph; `events` = only receive call webhooks from Meta, calls stay on the partner',
});

export const MetaCallingBody = z
  .union([
    z.strictObject({
      code: z
        .string()
        .min(1)
        .max(2048)
        .openapi({ description: 'Code from FB.login (single use, ~30 s)' }),
      wabaId: MetaId.optional(),
      phoneNumberId: MetaId.optional(),
      mode: MetaCallingModeField,
    }),
    z.strictObject({
      accessToken: z.string().min(20).max(4096).openapi({
        description:
          'A System User access token with this WABA (platform team only: admin route or superadmin full access)',
      }),
      mode: MetaCallingModeField,
    }),
  ])
  .openapi('WhatsAppMetaCallingInput');

export const MetaCallingOffBody = z
  .strictObject({
    turnOffAtWhatsApp: z
      .boolean()
      .optional()
      .openapi({ description: 'Also turn calling off at WhatsApp (default false)' }),
  })
  .openapi('WhatsAppMetaCallingOffInput');

/** SAC-T11: switch a managed number to Meta direct (our Embedded Signup for the same number). */
export const SwitchToMetaBody = z
  .strictObject({
    code: z.string().min(1).max(2048).openapi({ description: 'Code from FB.login (single use)' }),
    wabaId: MetaId,
    phoneNumberId: MetaId,
    mode: z.enum(WA_MODES).optional(),
  })
  .openapi('WhatsAppSwitchToMetaInput');

export const EmbeddedSignupBody = z
  .strictObject({
    code: z.string().min(1).max(2048).openapi({ description: 'Code from FB.login (single use)' }),
    sessionInfo: z
      .strictObject({
        wabaId: MetaId.optional(),
        phoneNumberId: MetaId.optional(),
        /** Meta's WhatsApp account id when sent apart from the Messaging account (2026). */
        waacId: MetaId.optional(),
      })
      .optional()
      .openapi({ description: 'WA_EMBEDDED_SIGNUP ids — hints, verified against debug_token' }),
    mode: z.enum(WA_MODES),
  })
  .openapi('WhatsAppEmbeddedSignupInput');
export type EmbeddedSignupInput = z.infer<typeof EmbeddedSignupBody>;

export const RenameChannelBody = z
  .strictObject({ label: z.string().trim().min(1).max(WHATSAPP_LIMITS.labelMax) })
  .openapi('WhatsAppRenameInput');

export const RegisterPinBody = z
  .strictObject({
    /** Optional: without it the platform's configured PIN is used. */
    pin: z
      .string()
      .regex(/^\d{6}$/, 'Must be the 6-digit two-step verification PIN')
      .optional(),
  })
  .openapi('WhatsAppRegisterPinInput');

export const ListChannelsQuery = z.strictObject({
  status: z.enum(WA_CHANNEL_STATUSES).optional(),
});
export type ListChannelsQueryInput = z.infer<typeof ListChannelsQuery>;

// ── superadmin ─────────────────────────────────────────────────────────────

export const AdminDisconnectBody = z
  .strictObject({ reason: z.string().trim().min(3).max(200) })
  .openapi('WhatsAppAdminDisconnectInput');

export const WhatsAppSolutionIdBody = z
  .strictObject({
    solutionId: z
      .string()
      .max(64)
      .regex(/^\d+$/, 'Must be a digits-only Meta Partner Solution id')
      .nullable(),
  })
  .openapi('WhatsAppSolutionIdInput');

/** Phase 9 `metaPayer` + the Phase 11 price override (schema in `whatsapp-billing`). */
export { AccountWhatsAppBillingBody as WhatsAppBillingBody } from '../whatsapp-billing/admin.schema';

export const ManualConnectBody = z
  .strictObject({
    wabaId: MetaId,
    phoneNumberId: MetaId,
    accessToken: z
      .string()
      .min(20)
      .max(1000)
      .openapi({ description: 'System User token (never stored in plain text)' }),
  })
  .openapi('WhatsAppManualConnectInput');

/** PN: the partner (Pinnacle) API key of a managed number — never stored or echoed in plain text. */
const PartnerApiKey = z.string().trim().min(8).max(512).regex(/^\S+$/, 'No spaces').openapi({
  description: 'Partner API key (Admin → Manage API Keys); sealed at rest, never echoed',
});

const PartnerCreditLine = z.enum(['partner_pending', 'partner_active']).openapi({
  description:
    "The partner credit line as the partner panel shows it: requested (`partner_pending`, the number stays 'action needed') or approved (`partner_active`)",
});

export const ManagedNumberBody = z
  .strictObject({
    label: z.string().trim().min(1).max(60),
    wabaId: MetaId,
    phoneNumberId: MetaId,
    apiKey: PartnerApiKey,
    creditLine: PartnerCreditLine,
  })
  .openapi('WhatsAppManagedNumberInput');

export const ManagedKeyBody = z
  .strictObject({ apiKey: PartnerApiKey })
  .openapi('WhatsAppManagedKeyInput');

export const ManagedCreditLineBody = z
  .strictObject({ status: PartnerCreditLine })
  .openapi('WhatsAppManagedCreditLineInput');

export const ConfirmCreditLineBody = z
  .strictObject({ confirmed: z.literal(true) })
  .openapi('WhatsAppCreditLineConfirmationInput');

export const EventParams = z.strictObject({ id: ObjectIdSchema });

export const ListEventsQuery = z.strictObject({
  status: z.enum(META_EVENT_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ── JS: Pinnacle Joint Solution credit line (superadmin) ───────────────────

const L = WHATSAPP_JOINT_LIMITS;
export const JointSolutionBody = z
  .strictObject({
    enabled: z.boolean().optional(),
    apiKey: z
      .string()
      .trim()
      .min(L.apiKeyMin)
      .max(L.apiKeyMax)
      .regex(/^\S+$/, 'The API key has no spaces')
      .nullable()
      .optional()
      .openapi({
        description: 'Pinnacle console API key — stored sealed, never returned; null clears it',
      }),
    currency: z.enum(CREDIT_LINE_CURRENCIES).optional(),
    shareDelayMinutes: z
      .number()
      .int()
      .min(L.shareDelayMinutesMin)
      .max(L.shareDelayMinutesMax)
      .optional(),
    usageEveryHours: z
      .number()
      .int()
      .min(L.usageEveryHoursMin)
      .max(L.usageEveryHoursMax)
      .optional(),
  })
  .openapi('WhatsAppJointSolutionInput');

export const JointDisableBody = z
  .strictObject({ reason: z.string().trim().min(L.suspendReasonMin).max(L.suspendReasonMax) })
  .openapi('WhatsAppJointCreditLineDisableInput');

/** A real UTC calendar day (`2026-02-30` is refused, not rolled over to March). */
const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((v) => {
    const t = Date.parse(`${v}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
  }, 'Not a real date');
export const JointUsageQuery = z.strictObject({
  accountId: ObjectIdSchema.optional(),
  from: Day.optional(),
  to: Day.optional(),
});

export const ListMetaCallErrorsQuery = z.strictObject({
  accountId: ObjectIdSchema.optional(),
  channelId: ObjectIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
});

// ── dev simulator ──────────────────────────────────────────────────────────

/** Phase 9 kinds + the Phase 10 inbox kinds + the Phase 11 template / billing kinds (one endpoint). */
export const ALL_SIMULATOR_KINDS = [
  ...SIMULATOR_KINDS,
  ...INBOX_SIMULATOR_KINDS.filter((k) => !(SIMULATOR_KINDS as readonly string[]).includes(k)),
  ...TEMPLATE_SIMULATOR_KINDS,
  ...CALLING_SIMULATOR_KINDS,
] as const;

export const SimulatorBody = z
  .strictObject({
    channelId: ObjectIdSchema,
    kind: z.enum(ALL_SIMULATOR_KINDS),
    /** Inbox kinds: the customer (default a test number), text, conversation, days. */
    from: z
      .string()
      .trim()
      .regex(/^\+?\d[\d\s-]{5,19}$/)
      .optional(),
    text: z.string().trim().min(1).max(1000).optional(),
    conversationId: ObjectIdSchema.optional(),
    days: z.number().int().min(1).max(3650).optional(),
    /** Phase 11 template kinds: our template id; `late_billable_status`: our message id. */
    templateId: ObjectIdSchema.optional(),
    messageId: ObjectIdSchema.optional(),
    /** Phase 12 calling kinds: the fake call (`user_hangup` / `user_dtmf`) and keys. */
    waCallId: z.string().trim().min(1).max(128).optional(),
    digits: z
      .string()
      .regex(/^[0-9*#]{1,20}$/)
      .optional(),
  })
  .openapi('WhatsAppSimulatorInput');

/** `POST /dev/meta/calls/user-call` — the fake customer calls the number. */
/** PN (dev only): a fake number "at Pinnacle" and its test API key. */
export const SeedManagedNumberBody = z
  .strictObject({
    businessName: z.string().trim().min(1).max(100).optional(),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[\d\s-]{8,20}$/)
      .optional(),
  })
  .openapi('DevSeedManagedNumberInput');

export const SimulatedUserCallBody = z
  .strictObject({
    channelId: ObjectIdSchema,
    from: z
      .string()
      .trim()
      .regex(/^\+?\d[\d\s-]{5,19}$/)
      .optional(),
  })
  .openapi('WhatsAppSimulatedUserCall');

/** PIN: reveal a managed number's partner API key — the superadmin's own password (+ code). */
export const PartnerKeyRevealBody = z
  .strictObject({
    password: z.string().min(1).max(200),
    code: z.string().min(6).max(64).optional(),
  })
  .openapi('PartnerKeyRevealInput');

/** PIN: run one read-only partner API operation (an id from the catalogue with `tryIt`). */
export const PartnerTryBody = z
  .strictObject({ endpointId: z.string().min(1).max(64) })
  .openapi('PartnerTryInput');
