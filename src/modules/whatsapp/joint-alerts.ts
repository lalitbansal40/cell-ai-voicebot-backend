import { getLogger } from '../../shared/logger';
import { notifyPlatform } from '../notifications/notifications.service';

import type { WhatsAppContext } from './context';

/** Set while superadmins already know the console key is refused (cleared on a new key). */
export const JOINT_KEY_ALERT = 'wa:joint:key-invalid-alert';

/** JS: the console refused the key — superadmins hear about it once (until the key changes). */
export const alertJointKeyInvalid = async (ctx: Pick<WhatsAppContext, 'redis'>): Promise<void> => {
  getLogger().warn({ metric: 'wa_joint_key_invalid' }, 'whatsapp joint: console key refused');
  const first = await ctx.redis.set(JOINT_KEY_ALERT, '1', 'NX').catch(() => null);
  if (first !== 'OK') return;
  await notifyPlatform({
    type: 'whatsapp.joint_credit_line_failed',
    title: 'Pinnacle console key rejected',
    body: 'Pinnacle refused the Joint Solution console API key — new Meta-direct numbers wait for billing. Replace the key in Superadmin → WhatsApp.',
    link: '/admin/whatsapp',
  }).catch(() => 0);
};

/** A new key: the next refusal alerts again. */
export const clearJointKeyAlert = async (ctx: Pick<WhatsAppContext, 'redis'>): Promise<void> => {
  await ctx.redis.del(JOINT_KEY_ALERT).catch(() => 0);
};

/** JS: a number's credit line could not be shared after every attempt. */
export const alertJointShareFailed = async (numberLabel: string, why: string): Promise<void> => {
  await notifyPlatform({
    type: 'whatsapp.joint_credit_line_failed',
    title: 'Joint Solution credit line failed',
    body: `${numberLabel}: Pinnacle did not share its credit line — ${why}`.slice(0, 500),
    link: '/admin/accounts',
  }).catch(() => 0);
};
