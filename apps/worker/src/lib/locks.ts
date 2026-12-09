import type Redis from "ioredis";
import { LOCK_KEYS, LOCK_TTL } from "@gmp/shared";

/** Redis SET NX PX lock — prevents two workers using same account simultaneously */
export async function acquireAccountLock(
  redis: Redis,
  accountId: string,
  ttlSec = LOCK_TTL.accountSec,
): Promise<string | null> {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ok = await redis.set(LOCK_KEYS.account(accountId), token, "EX", ttlSec, "NX");
  return ok === "OK" ? token : null;
}

export async function renewAccountLock(
  redis: Redis,
  accountId: string,
  token: string,
  ttlSec = LOCK_TTL.accountSec,
): Promise<boolean> {
  const key = LOCK_KEYS.account(accountId);
  const current = await redis.get(key);
  if (current !== token) return false;
  await redis.expire(key, ttlSec);
  return true;
}

export async function releaseAccountLock(redis: Redis, accountId: string, token: string) {
  const key = LOCK_KEYS.account(accountId);
  const current = await redis.get(key);
  if (current === token) await redis.del(key);
}

/** Simple global semaphore via Redis INCR/DECR with TTL safety */
export async function tryAcquireGlobalSlot(
  redis: Redis,
  maxSlots: number,
): Promise<boolean> {
  const n = await redis.incr(LOCK_KEYS.globalSlots);
  if (n === 1) await redis.expire(LOCK_KEYS.globalSlots, 3600);
  if (n > maxSlots) {
    await redis.decr(LOCK_KEYS.globalSlots);
    return false;
  }
  return true;
}

export async function releaseGlobalSlot(redis: Redis) {
  const n = await redis.decr(LOCK_KEYS.globalSlots);
  if (n < 0) await redis.set(LOCK_KEYS.globalSlots, "0");
}
