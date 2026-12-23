import { randomBytes } from 'node:crypto';

import type { WhatsAppContext } from './context';

/** Deletes the key only while it still holds our token (a lock that expired and was taken again stays). */
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

type LockRedis = Pick<WhatsAppContext['redis'], 'set' | 'eval'>;

export interface JointLock {
  key: string;
  token: string;
}

/**
 * JS: a Redis lock with a random token (SET NX PX). `null` → someone else holds it.
 * Redis down → a lock that holds nothing (the conditional writes still keep rows right).
 */
export const takeJointLock = async (
  redis: LockRedis,
  key: string,
  ttlMs: number,
): Promise<JointLock | null> => {
  const token = randomBytes(12).toString('hex');
  const res = await redis.set(key, token, 'PX', ttlMs, 'NX').catch(() => 'OK');
  return res === 'OK' ? { key, token } : null;
};

/** Releases only our own lock (Lua compare-and-delete). */
export const releaseJointLock = async (redis: LockRedis, lock: JointLock): Promise<void> => {
  await redis.eval(RELEASE, 1, lock.key, lock.token).catch(() => 0);
};
