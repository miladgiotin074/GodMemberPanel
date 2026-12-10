import type { FastifyReply, FastifyRequest } from "fastify";
import { LOCK_KEYS } from "@gmp/shared";
import { redis } from "./redis";
import { fail } from "./errors";

/** Fixed-window counter in Redis. true = allowed. Fails open when Redis is down. */
export async function allow(bucket: string, key: string, max: number, windowSec: number) {
  try {
    const k = LOCK_KEYS.rateLimit(bucket, key);
    const n = await redis.incr(k);
    // First hit opens the window (EXPIRE … NX would need Redis 7)
    if (n === 1) await redis.expire(k, windowSec);
    else if ((await redis.ttl(k)) < 0) await redis.expire(k, windowSec);
    return n <= max;
  } catch {
    return true;
  }
}

/** preHandler: `max` requests per `windowSec` per client IP (or admin, when signed in). */
export function rateLimit(bucket: string, max: number, windowSec: number) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const who = (req.user as { sub?: string } | undefined)?.sub ?? req.ip;
    if (!(await allow(bucket, who, max, windowSec))) {
      reply.header("retry-after", String(windowSec));
      return fail(reply, 429, "RATE_LIMITED");
    }
  };
}
