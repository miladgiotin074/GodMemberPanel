import type Redis from "ioredis";
import { REDIS_CHANNELS } from "@gmp/shared";
import { createRedis } from "./redis";

type Listener = (payload: Record<string, unknown>) => void;

/**
 * One Redis subscriber shared by every SSE client, fanned out per order id.
 * (Previously each open order page created its own Redis connection.)
 */
let sub: Redis | null = null;
const listeners = new Map<string, Set<Listener>>();

function ensureSubscriber() {
  if (sub) return sub;
  sub = createRedis();
  sub.subscribe(REDIS_CHANNELS.ORDER_PROGRESS).catch((err) => {
    console.error("[progress-bus] subscribe failed", err);
  });
  sub.on("message", (_channel, message) => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(message);
    } catch {
      return;
    }
    const set = listeners.get(String(payload.orderId));
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch {
        /* ignore listener errors */
      }
    }
  });
  return sub;
}

export function onOrderProgress(orderId: string, fn: Listener) {
  ensureSubscriber();
  let set = listeners.get(orderId);
  if (!set) {
    set = new Set();
    listeners.set(orderId, set);
  }
  set.add(fn);
  return () => {
    const current = listeners.get(orderId);
    if (!current) return;
    current.delete(fn);
    if (!current.size) listeners.delete(orderId);
  };
}

export async function closeProgressBus() {
  listeners.clear();
  if (sub) {
    await sub.quit().catch(() => undefined);
    sub = null;
  }
}
