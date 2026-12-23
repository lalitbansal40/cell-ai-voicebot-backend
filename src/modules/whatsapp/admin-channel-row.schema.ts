import {
  CREDIT_LINE_VIAS,
  META_PAYERS,
  WA_CHANNEL_STATUSES,
  WA_MODES,
} from '../../db/models/whatsapp-channel.model';
import { z } from '../../shared/openapi/zod';

/**
 * One number on the superadmin account detail (`whatsappChannels[]`) — also the answer of the
 * JS joint credit line actions. Never the partner key or the webhook secret.
 */
export const AdminWhatsAppChannelRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(WA_CHANNEL_STATUSES),
  mode: z.enum(WA_MODES),
  displayPhoneNumber: z.string().nullable(),
  verifiedName: z.string().nullable(),
  qualityRating: z.string(),
  messagingLimitTier: z.string().nullable(),
  metaPayer: z.enum(META_PAYERS),
  creditLineStatus: z.string(),
  creditLineAdminConfirmedAt: z.string().nullable(),
  webhookStatus: z.enum(['ok', 'failed', 'unknown']).nullable(),
  statusReasonStep: z.string().nullable(),
  connectedAt: z.string().nullable(),
  // PN: managed numbers (Pinnacle) — never the key or the webhook secret
  provider: z.string(),
  managed: z.boolean(),
  pinnacle: z
    .object({
      keyLast4: z.string().nullable(),
      webhookUrl: z.string().nullable(),
      webhookSetAt: z.string().nullable(),
      keyCheckedAt: z.string().nullable(),
      lastBalanceErrorAt: z.string().nullable(),
    })
    .nullable(),
  statusReasonCode: z.string().nullable(),
  // JS: Pinnacle Joint Solution credit line (null on numbers from before)
  creditLineVia: z.enum(CREDIT_LINE_VIAS).nullable(),
  creditLineRelayedAt: z.string().nullable(),
  creditLineSharedAt: z.string().nullable(),
  creditLineSuspendedAt: z.string().nullable(),
  creditLineSuspendReason: z.string().nullable(),
  creditLineError: z.string().nullable(),
});
