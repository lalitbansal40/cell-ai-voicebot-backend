import mongoose, { Schema, type Model, type Types } from 'mongoose';

import { basePlugin } from '../plugins/base';

import {
  BILLING_DAILY_CATEGORIES,
  type BillingDailyCategory,
} from './whatsapp-billing-daily.model';

/**
 * JS: what Meta billed on the Pinnacle Joint Solution credit line for one account × WABA ×
 * UTC day × category, what our per-message charges already covered, and what the usage job
 * charged the wallet for the rest (messages sent outside NotifyNow). One row per key; the
 * job only ever raises `recoveredMicros` (never refunds).
 */
export interface WhatsAppJointUsageDoc {
  _id: Types.ObjectId;
  accountId: Types.ObjectId;
  wabaId: string;
  /** `YYYY-MM-DD` (UTC, Meta's day). */
  day: string;
  category: BillingDailyCategory;
  metaVolume: number;
  metaCostMicros: number;
  /** Meta cost of our captured / late-charged messages of that WABA, day and category. */
  capturedMicros: number;
  /** Charged to the wallet so far by the usage job. */
  recoveredMicros: number;
  /** The selling price of the uncovered part at the last fetch. */
  chargedPriceMicros: number;
  lastFetchedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const micros = { type: Number, required: true, min: 0, default: 0 };

const schema = new Schema<WhatsAppJointUsageDoc>({
  accountId: { type: Schema.Types.ObjectId, required: true },
  wabaId: { type: String, required: true, maxlength: 64 },
  day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  category: { type: String, enum: BILLING_DAILY_CATEGORIES, required: true },
  metaVolume: micros,
  metaCostMicros: micros,
  capturedMicros: micros,
  recoveredMicros: micros,
  chargedPriceMicros: micros,
  lastFetchedAt: { type: Date, required: true },
});
schema.plugin(basePlugin);
schema.index({ accountId: 1, wabaId: 1, day: 1, category: 1 }, { unique: true });
schema.index({ day: -1 });

/** Platform reporting rows (superadmin, migration 0034) — read across accounts by design. */
export const WhatsAppJointUsageModel: Model<WhatsAppJointUsageDoc> =
  (mongoose.models.WhatsAppJointUsage as Model<WhatsAppJointUsageDoc> | undefined) ??
  mongoose.model<WhatsAppJointUsageDoc>('WhatsAppJointUsage', schema, 'whatsappJointUsage');
