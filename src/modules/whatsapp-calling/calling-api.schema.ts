import { INBOUND_ROUTES } from '../../db/models/whatsapp-channel.model';
import { registry } from '../../shared/openapi/registry';
import { z } from '../../shared/openapi/zod';
import { ObjectIdSchema } from '../../shared/validation/schemas';

import { CallingSettingsPatch, ProgramBody } from './calling.schema';

export const CallingParams = z.object({ id: ObjectIdSchema });
export const CallPriceQuery = z.strictObject({ contactId: ObjectIdSchema });
export const CallPriceSchema = registry.register(
  'WhatsAppCallPrice',
  z.object({
    channelId: z.string(),
    contactId: z.string(),
    senderLabel: z.string(),
    senderPhone: z.string().nullable(),
    market: z.string(),
    callPerMinuteMicros: z.number(),
    aiPerMinuteMicros: z.number(),
    pulseSec: z.number(),
  }),
);
export const PermissionQuery = z.object({
  channelId: ObjectIdSchema,
  contactId: ObjectIdSchema,
  refresh: z.enum(['true', 'false']).optional(),
});
export const PermissionRequestBody = z.object({
  channelId: ObjectIdSchema,
  contactId: ObjectIdSchema,
  body: z.string().trim().min(1).max(1024).optional(),
  /** Phase 18B: outside the 24 h window, this approved permission template (else the first). */
  templateId: ObjectIdSchema.optional(),
});
/** Phase 18B: ask many contacts at once with an approved permission template. */
export const BulkPermissionBody = z.strictObject({
  channelId: ObjectIdSchema,
  target: z
    .strictObject({
      contactIds: z.array(ObjectIdSchema).min(1).max(5_000).optional(),
      listId: ObjectIdSchema.optional(),
      segmentId: ObjectIdSchema.optional(),
    })
    .refine(
      (t) => [t.contactIds, t.listId, t.segmentId].filter((v) => v !== undefined).length === 1,
      { message: 'Give exactly one of contactIds, listId or segmentId' },
    ),
  templateId: ObjectIdSchema,
  variables: z.record(z.string().max(60), z.string().max(1024)).optional(),
});
export const BulkRunParams = z.object({ runId: ObjectIdSchema });
export const StartWhatsAppCallBody = z
  .object({
    channelId: ObjectIdSchema,
    contactId: ObjectIdSchema,
    mode: z.enum(['human', 'ai']),
    program: ProgramBody.nullable().optional(),
  })
  .refine((b) => b.mode !== 'ai' || Boolean(b.program), {
    path: ['program'],
    message: 'Choose a flow or an AI agent',
  });
export const CallHoldBody = z.object({ on: z.boolean() });
export const CallTransferBody = z.object({ userId: ObjectIdSchema.optional() });

export const CallingSettingsSchema = registry.register(
  'WhatsAppCallingSettings',
  z.object({
    channelId: z.string(),
    status: z.enum(['enabled', 'disabled', 'unavailable']),
    unavailableReason: z.string().nullable(),
    businessCallsAvailable: z.boolean(),
    businessCallsBlockedBy: z.string().nullable(),
    callIconVisibility: z.enum(['DEFAULT', 'DISABLE_ALL']),
    iconCountries: z.array(z.string()),
    callHours: CallingSettingsPatch.shape.callHours.unwrap(),
    callbackPermission: z.boolean(),
    inbound: z.object({
      route: z.enum(INBOUND_ROUTES),
      aiProgram: ProgramBody.nullable(),
      ringTimeoutSec: z.number(),
      ringUserIds: z.array(z.string()).nullable(),
    }),
    permissionRequestBody: z.string(),
    restrictions: z.array(
      z.object({
        type: z.string(),
        reason: z.string().nullable(),
        expiresAt: z.string().nullable(),
        active: z.boolean(),
      }),
    ),
    syncedAt: z.string().nullable(),
    lastError: z.string().nullable(),
    settingsSource: z.enum(['meta_read', 'partner_write']).nullable().openapi({
      description:
        'WPC: `partner_write` = a managed number — Pinnacle cannot report call settings, so these are the values last set here',
    }),
  }),
);

export const CallPermissionSchema = registry.register(
  'WhatsAppCallPermission',
  z.object({
    status: z.enum([
      'none',
      'requested',
      'temporary',
      'permanent',
      'declined',
      'expired',
      'revoked',
    ]),
    expiresAt: z.string().nullable(),
    canCall: z.boolean(),
    canRequest: z.boolean(),
    nextRequestAt: z.string().nullable(),
    reason: z.string().nullable(),
    history: z.array(z.object({ status: z.string(), at: z.string(), source: z.string() })),
  }),
);
export const CallMediaTicketSchema = registry.register(
  'WhatsAppCallMediaTicket',
  z.object({
    callId: z.string(),
    mediaTicket: z.string(),
    expiresAt: z.string(),
    wsPath: z.string(),
  }),
);

export const CallingDiagnoseBody = z
  .strictObject({
    contactPhone: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/, 'Use the +91… format')
      .optional(),
  })
  .openapi('WhatsAppCallingDiagnoseInput');

export const CallingDiagnoseSchema = registry.register(
  'WhatsAppCallingDiagnose',
  z.object({
    channelId: z.string(),
    checkedAt: z.string(),
    steps: z.array(
      z.object({
        key: z.enum(['token', 'phone', 'settings', 'webhook', 'send', 'permission']),
        ok: z.boolean().nullable().openapi({ description: '`null` = information only' }),
        detail: z.string(),
        metaCode: z.number().nullable(),
        httpStatus: z.number().nullable().optional(),
      }),
    ),
  }),
);
