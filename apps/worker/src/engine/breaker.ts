/**
 * Circuit breakers on Telegram's spam-limit answers (PEER_FLOOD / USER_RESTRICTED).
 * One account getting limited is normal; several *different* accounts limited
 * on the same order within a short window means the order (or, across orders,
 * the proxy IP / the whole pool) is being flagged — keep going and more
 * accounts get limited. So the order (or every order) waits a cooldown.
 */
import { LOCK_KEYS } from "@gmp/shared";
import { redis } from "../lib/redis";
import type { getSettings } from "../lib/settings";

type Settings = Awaited<ReturnType<typeof getSettings>>;

const orderUntilKey = (orderId: string) => `${LOCK_KEYS.breakerOrder(orderId)}:until`;

export interface BreakerTrip {
  scope: "order" | "pool";
  until: Date;
  signals: number;
}

/** Count one spam-limit signal; returns the breakers it tripped. */
export async function recordSpamSignal(orderId: string, accountId: string, s: Settings): Promise<BreakerTrip[]> {
  const now = Date.now();
  const windowMs = s.breakerWindowMin * 60_000;
  const orderKey = LOCK_KEYS.breakerOrder(orderId);
  const poolKey = LOCK_KEYS.breakerPool;
  const res = await redis
    .multi()
    .zadd(orderKey, now, accountId)
    .zremrangebyscore(orderKey, "-inf", now - windowMs)
    .zcard(orderKey)
    .pexpire(orderKey, windowMs * 2)
    .zadd(poolKey, now, `${orderId}:${accountId}`)
    .zremrangebyscore(poolKey, "-inf", now - windowMs)
    .zcard(poolKey)
    .pexpire(poolKey, windowMs * 2)
    .exec();
  const orderSignals = Number(res?.[2]?.[1] ?? 0);
  const poolSignals = Number(res?.[6]?.[1] ?? 0);

  const trips: BreakerTrip[] = [];
  if (orderSignals >= s.breakerOrderSignals) {
    const until = new Date(now + s.breakerOrderCooldownMin * 60_000);
    await redis.multi().set(orderUntilKey(orderId), String(until.getTime()), "PX", s.breakerOrderCooldownMin * 60_000).del(orderKey).exec();
    trips.push({ scope: "order", until, signals: orderSignals });
  }
  if (poolSignals >= s.breakerPoolSignals) {
    const until = new Date(now + s.breakerPoolCooldownMin * 60_000);
    await redis.multi().set(LOCK_KEYS.breakerPoolUntil, String(until.getTime()), "PX", s.breakerPoolCooldownMin * 60_000).del(poolKey).exec();
    trips.push({ scope: "pool", until, signals: poolSignals });
  }
  return trips;
}

async function untilOf(key: string) {
  const v = await redis.get(key);
  const t = Number(v);
  return v && t > Date.now() ? new Date(t) : null;
}

export const orderBreakerUntil = (orderId: string) => untilOf(orderUntilKey(orderId));
export const poolBreakerUntil = () => untilOf(LOCK_KEYS.breakerPoolUntil);

export async function clearOrderBreaker(orderId: string) {
  await redis.del(orderUntilKey(orderId), LOCK_KEYS.breakerOrder(orderId));
}
