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

const HOUR_SECONDS = 3600;

/**
 * JS: one platform bell per `key` while it lasts (`ttlSeconds`), so an hourly job or a
 * repeated Retry setup rings once. Redis down → rings (better twice than never).
 */
export const alertJointOnce = async (
  ctx: Pick<WhatsAppContext, 'redis'>,
  input: { key: string; ttlSeconds: number; title: string; body: string; link?: string },
): Promise<boolean> => {
  const first = await ctx.redis
    .set(`wa:joint:alert:${input.key}`, '1', 'EX', input.ttlSeconds, 'NX')
    .catch(() => 'OK');
  if (first !== 'OK') return false;
  await notifyPlatform({
    type: 'whatsapp.joint_credit_line_failed',
    title: input.title.slice(0, 120),
    body: input.body.slice(0, 500),
    link: input.link ?? '/admin/whatsapp',
  }).catch(() => 0);
  return true;
};

/** JS: a new number needs Pinnacle's line but no console key is set (rings every 6 h). */
export const alertJointKeyMissing = (ctx: Pick<WhatsAppContext, 'redis'>) =>
  alertJointOnce(ctx, {
    key: 'key-missing',
    ttlSeconds: 6 * HOUR_SECONDS,
    title: 'Pinnacle console key missing',
    body: 'A new Meta-direct number waits for billing: add the Joint Solution console API key in Superadmin → WhatsApp, then press Share now on the number.',
  });

/** JS: the relay of one number failed (Pinnacle's words, superadmins only; once a day). */
export const alertJointSetupFailed = (
  ctx: Pick<WhatsAppContext, 'redis'>,
  channelId: string,
  numberLabel: string,
  why: string,
) =>
  alertJointOnce(ctx, {
    key: `setup-failed:${channelId}`,
    ttlSeconds: 24 * HOUR_SECONDS,
    title: 'Joint Solution credit line failed',
    body: `${numberLabel}: the credit line could not be set up — ${why}. Fix it, then press Share now.`,
    link: '/admin/accounts',
  });
