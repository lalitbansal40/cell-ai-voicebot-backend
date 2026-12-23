import mongoose, { Schema, type Model, type Types } from 'mongoose';

import { basePlugin } from '../plugins/base';
import { tenantPlugin } from '../plugins/tenant';

export const NOTIFICATION_TYPES = [
  'wallet.low_balance',
  'wallet.exhausted',
  'wallet.topup_paid',
  'wallet.adjusted',
  'billing.refund_received',
  'billing.payment_unmatched',
  'billing.payment_mismatch',
  'billing.reconcile_mismatch',
  'campaign.completed',
  'campaign.paused',
  'campaign.run_skipped',
  'whatsapp.channel_needs_reconnect',
  'whatsapp.channel_restricted',
  'whatsapp.quality_low',
  'whatsapp.name_approved',
  'whatsapp.name_rejected',
  'whatsapp.channel_disconnected_by_admin',
  'inbox.message_received',
  'inbox.conversation_assigned',
  'template.approved',
  'template.rejected',
  'template.paused',
  'template.disabled',
  'template.category_changed',
  'template.quality_low',
  'wallet.whatsapp_late_charge',
  'call.whatsapp_missed',
  'whatsapp.call_permission_granted',
  'whatsapp.call_permission_declined',
  'whatsapp.calling_restricted',
  'whatsapp.call_permission_revoked',
  // Phase 14
  'analytics.reconcile_mismatch',
  // Phase 15
  'webhook.endpoint_disabled',
  'contacts.erase_completed',
  'account.export_ready',
  'account.delete_scheduled',
  // Phase 18: SIP line
  'sip.spend_guard_paused',
  'sip.trunk_down',
  // Phase 20: an incoming phone call nobody took
  'call.sip_missed',
  // Phase 18B
  'whatsapp.call_permission_bulk_done',
  // Phase 19
  'account.reseller_signed_up',
  'reseller.approved',
  'wallet.credit_received',
  'wallet.customer_low_balance',
  'whatsapp_campaign.completed',
  'whatsapp_campaign.paused',
  // VAPI: Cell24x7 refused our token / credits / a batch (superadmins)
  'voice_api.provider_error',
  // PN: the partner (Pinnacle) wallet is empty — managed numbers fail (superadmins)
  'whatsapp.provider_balance_low',
  // SAC-T4: Meta stopped delivering a number's events to us
  'whatsapp.webhook_missing',
  // SAC-T8: a scheduled AI WhatsApp call could not be placed (its creator)
  'whatsapp.scheduled_call_failed',
  // PMC: the Meta access for a managed number's calls stopped working
  'whatsapp.meta_calling_broken',
  // JS: a Joint Solution credit line could not be shared / the console key was refused (superadmins)
  'whatsapp.joint_credit_line_failed',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** Kept 90 days (data-model.md §Notification). */
export const NOTIFICATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export interface NotificationDoc {
  _id: Types.ObjectId;
  accountId: Types.ObjectId;
  /** One row per recipient (fan-out at creation → each user has their own read state). */
  userId: Types.ObjectId;
  type: NotificationType;
  title: string;
  body: string;
  /** In-app route, e.g. `/wallet`. */
  link: string | null;
  readAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<NotificationDoc>({
  userId: { type: Schema.Types.ObjectId, required: true },
  type: { type: String, enum: NOTIFICATION_TYPES, required: true },
  title: { type: String, required: true, maxlength: 120 },
  body: { type: String, required: true, maxlength: 500 },
  link: { type: String, default: null, maxlength: 200 },
  readAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
});
schema.plugin(basePlugin, { hide: ['expiresAt'] });
schema.plugin(tenantPlugin);
schema.index({ accountId: 1, userId: 1, readAt: 1, createdAt: -1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** In-app notifications (the header bell). */
export const NotificationModel: Model<NotificationDoc> =
  (mongoose.models.Notification as Model<NotificationDoc> | undefined) ??
  mongoose.model<NotificationDoc>('Notification', schema, 'notifications');
