import type Redis from "ioredis";
import { LOCK_KEYS, LOCK_TTL } from "@gmp/shared";

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0`;

const RENEW_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("expire", KEYS[1], ARGV[2])
end
return 0`;

// Sorted-set semaphore: expired holders are dropped before counting, so a
// crashed worker can never leak slots (the old INCR/DECR counter could).
const SEM_ACQUIRE_LUA = `
local now = tonumber(ARGV[1])
redis.call("zremrangebyscore", KEYS[1], "-inf", now)
if redis.call("zcard", KEYS[1]) < tonumber(ARGV[2]) then
  redis.call("zadd", KEYS[1], now + tonumber(ARGV[3]), ARGV[4])
  redis.call("pexpire", KEYS[1], tonumber(ARGV[3]) * 2)
  return 1
end
return 0`;

const SEM_RENEW_LUA = `
if redis.call("zscore", KEYS[1], ARGV[1]) then
  redis.call("zadd", KEYS[1], tonumber(ARGV[2]), ARGV[1])
  redis.call("pexpire", KEYS[1], tonumber(ARGV[3]) * 2)
  return 1
end
return 0`;

function newToken() {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function acquire(redis: Redis, key: string, ttlSec: number) {
  const token = newToken();
  const ok = await redis.set(key, token, "EX", ttlSec, "NX");
  return ok === "OK" ? token : null;
}

async function renew(redis: Redis, key: string, token: string, ttlSec: number) {
  return (await redis.eval(RENEW_LUA, 1, key, token, String(ttlSec))) === 1;
}

async function release(redis: Redis, key: string, token: string) {
  await redis.eval(RELEASE_LUA, 1, key, token);
}

/** Redis SET NX lock — prevents two workers using the same account simultaneously. renew → false = lost */
export const acquireAccountLock = (redis: Redis, accountId: string, ttlSec = LOCK_TTL.accountSec) =>
  acquire(redis, LOCK_KEYS.account(accountId), ttlSec);
export const renewAccountLock = (redis: Redis, accountId: string, token: string, ttlSec = LOCK_TTL.accountSec) =>
  renew(redis, LOCK_KEYS.account(accountId), token, ttlSec);
export const releaseAccountLock = (redis: Redis, accountId: string, token: string) =>
  release(redis, LOCK_KEYS.account(accountId), token);

/** One processor per order, even if several jobs for it are queued */
export const acquireOrderLock = (redis: Redis, orderId: string, ttlSec = LOCK_TTL.orderSec) =>
  acquire(redis, LOCK_KEYS.order(orderId), ttlSec);
export const renewOrderLock = (redis: Redis, orderId: string, token: string, ttlSec = LOCK_TTL.orderSec) =>
  renew(redis, LOCK_KEYS.order(orderId), token, ttlSec);
export const releaseOrderLock = (redis: Redis, orderId: string, token: string) =>
  release(redis, LOCK_KEYS.order(orderId), token);

/** Global cap on simultaneously connected accounts (across all orders/workers) */
export async function tryAcquireGlobalSlot(redis: Redis, maxSlots: number): Promise<string | null> {
  const token = newToken();
  const ok = await redis.eval(
    SEM_ACQUIRE_LUA,
    1,
    LOCK_KEYS.globalSlots,
    String(Date.now()),
    String(maxSlots),
    String(LOCK_TTL.globalSlotSec * 1000),
    token,
  );
  return ok === 1 ? token : null;
}

/** false = the slot expired meanwhile (someone else may have taken it) */
export async function renewGlobalSlot(redis: Redis, token: string) {
  const ttlMs = LOCK_TTL.globalSlotSec * 1000;
  return (await redis.eval(SEM_RENEW_LUA, 1, LOCK_KEYS.globalSlots, token, String(Date.now() + ttlMs), String(ttlMs))) === 1;
}

/** Accounts whose lock is held right now (busy in an order, a health check or a leave). */
export async function lockedAccounts(redis: Redis, ids: string[]) {
  const busy = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const pipe = redis.pipeline();
    for (const id of chunk) pipe.exists(LOCK_KEYS.account(id));
    const res = (await pipe.exec()) ?? [];
    res.forEach(([err, n], j) => {
      if (!err && Number(n) > 0) busy.add(chunk[j]);
    });
  }
  return busy;
}

export async function releaseGlobalSlot(redis: Redis, token: string) {
  await redis.zrem(LOCK_KEYS.globalSlots, token);
}
