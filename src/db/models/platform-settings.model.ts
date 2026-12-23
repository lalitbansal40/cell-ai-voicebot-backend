import mongoose, { Schema, type Model, type Types } from 'mongoose';

import {
  WHATSAPP_BILLING_LIMITS,
  WHATSAPP_CALL_LIMITS,
  WHATSAPP_JOINT_LIMITS,
} from '../../config/limits';
import { basePlugin } from '../plugins/base';

export const PLATFORM_SETTING_KEYS = [
  'whatsappBilling',
  'whatsappEmbeddedSignup',
  'whatsappCalling',
  'callingWindowCeiling',
  // Phase 17: last backup, restore drill and release, written by the ops commands
  'opsStatus',
  // Phase 19: who may sign up on their own
  'signup',
  // JS: Pinnacle Joint Solution credit line for new Meta-direct numbers (superadmin)
  'whatsappJointSolution',
] as const;
export type PlatformSettingKey = (typeof PLATFORM_SETTING_KEYS)[number];

/** Global WhatsApp price settings (superadmin). Accounts may override them. */
export interface WhatsAppBillingSettings {
  /** Our markup on Meta's rate, basis points (1500 = 15 %). */
  markupBps: number;
  /** Added to every message (micros); also the only charge for customer-pays accounts. */
  platformFeeMicros: number;
  /** Holds without a decisive status are released after this many hours. */
  holdMaxAgeHours: number;
}

export const DEFAULT_WHATSAPP_BILLING_SETTINGS: WhatsAppBillingSettings = {
  markupBps: WHATSAPP_BILLING_LIMITS.defaultMarkupBps,
  platformFeeMicros: 0,
  holdMaxAgeHours: WHATSAPP_BILLING_LIMITS.holdMaxAgeMs / 3_600_000,
};

/** Global WhatsApp call price settings (superadmin, Phase 12). Accounts may override them. */
export interface WhatsAppCallingSettings {
  /** Our markup on Meta's per-minute rate, basis points (1500 = 15 %). */
  markupBps: number;
  /** Added per call minute (micros); the only call charge for customer-pays accounts. */
  platformFeePerMinuteMicros: number;
  /** First hold of a business-initiated call, minutes of the call price. */
  holdMinutes: number;
  /** Each hold extension, minutes. */
  holdExtendMinutes: number;
}

/** Public Meta Partner Solution id used only for platform-payer Embedded Signup. */
export interface WhatsAppEmbeddedSignupSettings {
  solutionId: string | null;
}

/** Currencies Meta's credit sharing supports (also the Joint Solution share currency). */
export const CREDIT_LINE_CURRENCIES = ['AUD', 'EUR', 'GBP', 'IDR', 'INR', 'USD'] as const;
export type CreditLineCurrency = (typeof CREDIT_LINE_CURRENCIES)[number];

/**
 * JS: Pinnacle Joint Solution credit line. The console API key is sealed (`sealSecret`) and
 * never leaves the server — the API shows its last 4 characters only.
 */
export interface WhatsAppJointSolutionSettings {
  enabled: boolean;
  consoleApiKeySealed: string | null;
  currency: CreditLineCurrency;
  /** Minutes between the relay (console step 2) and the share (step 3). */
  shareDelayMinutes: number;
  /** Meta's bill is fetched and charged to wallets this often. */
  usageEveryHours: number;
}

export const DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS: WhatsAppJointSolutionSettings = {
  enabled: false,
  consoleApiKeySealed: null,
  currency: 'INR',
  shareDelayMinutes: WHATSAPP_JOINT_LIMITS.shareDelayMinutesDefault,
  usageEveryHours: WHATSAPP_JOINT_LIMITS.usageEveryHoursDefault,
};

const jointSolutionProblems = (value: unknown): string[] => {
  const s = value as Partial<WhatsAppJointSolutionSettings> | null;
  if (!s || typeof s !== 'object') return ['A value is required'];
  const problems: string[] = [];
  if (typeof s.enabled !== 'boolean') problems.push('enabled must be true or false');
  if (
    s.consoleApiKeySealed !== null &&
    (typeof s.consoleApiKeySealed !== 'string' || !s.consoleApiKeySealed)
  ) {
    problems.push('consoleApiKeySealed must be a sealed value or null');
  }
  if (!CREDIT_LINE_CURRENCIES.includes(s.currency as CreditLineCurrency)) {
    problems.push(`currency must be one of ${CREDIT_LINE_CURRENCIES.join(', ')}`);
  }
  const whole = (field: 'shareDelayMinutes' | 'usageEveryHours', min: number, max: number) => {
    const n = s[field];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
      problems.push(`${field} must be a whole number from ${String(min)} to ${String(max)}`);
    }
  };
  whole(
    'shareDelayMinutes',
    WHATSAPP_JOINT_LIMITS.shareDelayMinutesMin,
    WHATSAPP_JOINT_LIMITS.shareDelayMinutesMax,
  );
  whole(
    'usageEveryHours',
    WHATSAPP_JOINT_LIMITS.usageEveryHoursMin,
    WHATSAPP_JOINT_LIMITS.usageEveryHoursMax,
  );
  for (const field of Object.keys(s)) {
    if (!(field in DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS)) {
      problems.push(`${field} is not a setting`);
    }
  }
  return problems;
};

export const DEFAULT_WHATSAPP_CALLING_SETTINGS: WhatsAppCallingSettings = {
  markupBps: WHATSAPP_BILLING_LIMITS.defaultMarkupBps,
  platformFeePerMinuteMicros: 0,
  holdMinutes: WHATSAPP_CALL_LIMITS.holdMinutes,
  holdExtendMinutes: WHATSAPP_CALL_LIMITS.holdExtendMinutes,
};

/** The widest calling hours an account may save (a value to confirm with the client). */
export interface CallingWindowCeiling {
  start: string;
  end: string;
}

export const DEFAULT_CALLING_WINDOW_CEILING: CallingWindowCeiling = {
  start: '08:00',
  end: '19:00',
};

/** Phase 19: open signup (no e-mail) and whether resellers may sign up on their own. */
export const RESELLER_SIGNUP_MODES = ['open', 'approval', 'closed'] as const;
export type ResellerSignupMode = (typeof RESELLER_SIGNUP_MODES)[number];
export interface SignupSettings {
  open: boolean;
  resellerSignup: ResellerSignupMode;
}
export const DEFAULT_SIGNUP_SETTINGS: SignupSettings = { open: true, resellerSignup: 'open' };

export interface PlatformSettingsValues {
  signup: SignupSettings;
  callingWindowCeiling: CallingWindowCeiling;
  whatsappBilling: WhatsAppBillingSettings;
  whatsappEmbeddedSignup: WhatsAppEmbeddedSignupSettings;
  whatsappCalling: WhatsAppCallingSettings;
  /** Phase 17: written by the ops commands (`modules/ops/ops-status.ts`), never by a form. */
  opsStatus: Record<string, unknown>;
  whatsappJointSolution: WhatsAppJointSolutionSettings;
}

export interface PlatformSettingsDoc<K extends PlatformSettingKey = PlatformSettingKey> {
  _id: Types.ObjectId;
  key: K;
  value: PlatformSettingsValues[K];
  updatedBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

type Range = readonly [min: number, max: number];

/** Allowed whole-number range of every field, per key. */
const VALUE_RANGES: {
  [
    K in Exclude<
      PlatformSettingKey,
      | 'callingWindowCeiling'
      | 'opsStatus'
      | 'signup'
      | 'whatsappEmbeddedSignup'
      | 'whatsappJointSolution'
    >
  ]: Record<keyof PlatformSettingsValues[K], Range>;
} = {
  whatsappBilling: {
    markupBps: [0, 100_000],
    platformFeeMicros: [0, Number.MAX_SAFE_INTEGER],
    holdMaxAgeHours: [1, 24 * 30],
  },
  whatsappCalling: {
    markupBps: [0, 100_000],
    platformFeePerMinuteMicros: [0, Number.MAX_SAFE_INTEGER],
    holdMinutes: [1, 60],
    holdExtendMinutes: [1, 60],
  },
};

/** Problems of a settings value for its key (empty = valid). */
export const platformSettingProblems = (key: unknown, value: unknown): string[] => {
  if (key === 'opsStatus') {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? []
      : ['A status is required'];
  }
  if (key === 'signup') {
    const s = value as Partial<SignupSettings> | null;
    const problems: string[] = [];
    if (typeof s?.open !== 'boolean') problems.push('open must be true or false');
    if (!RESELLER_SIGNUP_MODES.includes(s?.resellerSignup as ResellerSignupMode)) {
      problems.push('resellerSignup must be open, approval or closed');
    }
    for (const field of Object.keys(s ?? {})) {
      if (field !== 'open' && field !== 'resellerSignup')
        problems.push(`${field} is not a setting`);
    }
    return problems;
  }
  if (key === 'whatsappEmbeddedSignup') {
    const s = value as Partial<WhatsAppEmbeddedSignupSettings> | null;
    if (
      s?.solutionId !== null &&
      (typeof s?.solutionId !== 'string' || s.solutionId.length > 64 || !/^\d+$/.test(s.solutionId))
    ) {
      return ['solutionId must be a digits-only Meta id or null'];
    }
    return Object.keys(s ?? {}).every((field) => field === 'solutionId')
      ? []
      : ['Unknown WhatsApp Embedded Signup setting'];
  }
  if (key === 'whatsappJointSolution') return jointSolutionProblems(value);
  if (key === 'callingWindowCeiling') {
    const w = value as Partial<CallingWindowCeiling> | null;
    return typeof w?.start === 'string' && typeof w.end === 'string'
      ? []
      : ['A window is required'];
  }
  const ranges = VALUE_RANGES[key as keyof typeof VALUE_RANGES] as
    Record<string, Range> | undefined;
  if (!ranges) return ['Unknown setting'];
  if (!value || typeof value !== 'object') return ['A value is required'];
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const [field, [min, max]] of Object.entries(ranges)) {
    const n = v[field];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
      problems.push(`${field} must be a whole number from ${String(min)} to ${String(max)}`);
    }
  }
  for (const field of Object.keys(v)) {
    if (!(field in ranges)) problems.push(`${field} is not a setting`);
  }
  return problems;
};

const schema = new Schema<PlatformSettingsDoc>(
  {
    key: { type: String, enum: PLATFORM_SETTING_KEYS, required: true },
    // one value shape per key (`VALUE_RANGES`)
    value: {
      type: Schema.Types.Mixed,
      required: true,
      validate: {
        // document validation: `this` is the row; `updateOne(…, { runValidators })`: the query
        validator: function (v: unknown) {
          const key =
            this instanceof mongoose.Query
              ? (this.getFilter() as { key?: unknown }).key
              : (this as { key?: unknown }).key;
          return platformSettingProblems(key, v).length === 0;
        },
        message: 'Invalid settings value',
      },
    },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { minimize: false },
);
schema.plugin(basePlugin);
schema.index({ key: 1 }, { unique: true });

/** Platform-wide settings, one row per key, no `accountId` (data-model.md §2.9). Reads fall back to code defaults. */
export const PlatformSettingsModel: Model<PlatformSettingsDoc> =
  (mongoose.models.PlatformSettings as Model<PlatformSettingsDoc> | undefined) ??
  mongoose.model<PlatformSettingsDoc>('PlatformSettings', schema, 'platformSettings');
