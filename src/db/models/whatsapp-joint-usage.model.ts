import mongoose, { Schema, type Model, type Types } from 'mongoose';

import { basePlugin } from '../plugins/base';

import {
  BILLING_DAILY_CATEGORIES,
  type BillingDailyCategory,
} from './whatsapp-billing-daily.model';

/**
 * JS: what Meta billed (REGULAR points only) on the Pinnacle Joint Solution credit line for
 * one account × WABA × closed UTC day × category, how many of those messages went through
 * NotifyNow (already charged per message), and what the usage job charged the wallet for
 * the rest (messages sent outside NotifyNow). The money truth is the ledger (entries with
 * `ref.id = wa-joint:{waba}:{day}:{category}`); `recoveredMicros` mirrors it, written in the
 * same transaction as each entry, and `seq` counts the entries (each posting is conditional
 * on the `seq` it read, so a crash or a second worker can't post twice).
 */
export interface WhatsAppJointUsageDoc {
  _id: Types.ObjectId;
  accountId: Types.ObjectId;
  wabaId: string;
  /** `YYYY-MM-DD` (UTC, Meta's day). */
  day: string;
  category: BillingDailyCategory;
  /** Meta's REGULAR (paid) volume of this account's numbers. */
  metaVolume: number;
  metaCostMicros: number;
  /** Our messages of that day (send time) held / captured / late-charged. */
  ourVolume: number;
  /** Meta's volume our messages don't explain (the part charged here). */
  outsideVolume: number;
  /** Meta cost of the part our messages explain. */
  capturedMicros: number;
  /** The price of the outside volume at the last fetch (what the ledger should hold). */
  targetMicros: number;
  /** Net charged to the wallet so far (ledger debits − credits of this row). */
  recoveredMicros: number;
  /** Ledger entries posted for this row. */
  seq: number;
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
  ourVolume: micros,
  outsideVolume: micros,
  capturedMicros: micros,
  targetMicros: micros,
  recoveredMicros: micros,
  seq: micros,
  lastFetchedAt: { type: Date, required: true },
});
schema.plugin(basePlugin);
schema.index({ accountId: 1, wabaId: 1, day: 1, category: 1 }, { unique: true });
schema.index({ day: -1 });

/** Platform reporting rows (superadmin, migration 0034) — read across accounts by design. */
export const WhatsAppJointUsageModel: Model<WhatsAppJointUsageDoc> =
  (mongoose.models.WhatsAppJointUsage as Model<WhatsAppJointUsageDoc> | undefined) ??
  mongoose.model<WhatsAppJointUsageDoc>('WhatsAppJointUsage', schema, 'whatsappJointUsage');
