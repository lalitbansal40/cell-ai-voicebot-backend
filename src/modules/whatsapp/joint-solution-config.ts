import { Types } from 'mongoose';

import {
  DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS,
  PlatformSettingsModel,
  type WhatsAppJointSolutionSettings,
} from '../../db/models/platform-settings.model';

import { openSecret, type WhatsAppContext } from './context';
import { getWhatsAppSolutionId } from './embedded-signup-config';

/**
 * JS: the platform setting `whatsappJointSolution` (superadmin) — no env variable. Reads fall
 * back to the code defaults (off, no key), so a fresh server never takes the joint path.
 */
export const getJointSolutionSettings = async (): Promise<WhatsAppJointSolutionSettings> => {
  const row = await PlatformSettingsModel.findOne({ key: 'whatsappJointSolution' })
    .select({ value: 1 })
    .lean<{ value?: Partial<WhatsAppJointSolutionSettings> }>();
  return { ...DEFAULT_WHATSAPP_JOINT_SOLUTION_SETTINGS, ...(row?.value ?? {}) };
};

export const saveJointSolutionSettings = async (
  value: WhatsAppJointSolutionSettings,
  updatedBy: string | null,
): Promise<void> => {
  await PlatformSettingsModel.updateOne(
    { key: 'whatsappJointSolution' },
    {
      $set: {
        value,
        updatedBy:
          updatedBy && Types.ObjectId.isValid(updatedBy) ? new Types.ObjectId(updatedBy) : null,
      },
    },
    { upsert: true, runValidators: true },
  );
};

/** The console API key in clear (server-side use only); null when unset or unreadable. */
export const jointConsoleKey = (
  ctx: Pick<WhatsAppContext, 'key'>,
  settings: Pick<WhatsAppJointSolutionSettings, 'consoleApiKeySealed'>,
): string | null => {
  if (!settings.consoleApiKeySealed) return null;
  try {
    return openSecret(ctx, settings.consoleApiKeySealed);
  } catch {
    return null;
  }
};

/** The joint path runs for new numbers: on, with a key. */
export const jointSolutionActive = (
  ctx: Pick<WhatsAppContext, 'key'>,
  settings: WhatsAppJointSolutionSettings,
): boolean => settings.enabled && jointConsoleKey(ctx, settings) !== null;

/** `GET /admin/whatsapp/joint-solution` — never the key (its last 4 characters only). */
export const jointSolutionView = async (
  ctx: Pick<WhatsAppContext, 'key'>,
  settings?: WhatsAppJointSolutionSettings,
) => {
  const s = settings ?? (await getJointSolutionSettings());
  const key = jointConsoleKey(ctx, s);
  return {
    enabled: s.enabled,
    keyLast4: key ? key.slice(-4) : null,
    solutionId: await getWhatsAppSolutionId(),
    currency: s.currency,
    shareDelayMinutes: s.shareDelayMinutes,
    usageEveryHours: s.usageEveryHours,
  };
};
export type JointSolutionView = Awaited<ReturnType<typeof jointSolutionView>>;
