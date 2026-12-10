import { REDIS_CHANNELS, type OrderProgressEvent, type OrderStatus } from "@gmp/shared";
import { orderCounters, prisma, type OrderCounters } from "@gmp/db";
import { redis } from "./redis";

/**
 * Push the order's counters to open panels. Never throws: a failed publish
 * only means a panel refreshes a little later.
 */
export async function publishProgress(orderId: string, opts: { counters?: OrderCounters | null; message?: string } = {}) {
  try {
    const c = opts.counters ?? (await orderCounters(prisma, orderId));
    if (!c) return;
    const event: OrderProgressEvent = {
      orderId,
      status: c.status as OrderStatus,
      successCount: c.successCount,
      memberCount: c.memberCount,
      failedCount: c.failedCount,
      skippedCount: c.skippedCount,
      totalTargets: c.totalTargets,
      waitCode: c.waitCode,
      waitUntil: c.waitUntil ? new Date(c.waitUntil).toISOString() : null,
      message: opts.message,
      at: new Date().toISOString(),
    };
    await redis.publish(REDIS_CHANNELS.ORDER_PROGRESS, JSON.stringify(event));
  } catch (err) {
    console.error("[worker] publishProgress failed", (err as Error).message);
  }
}

/** Order log line (+ live update). Never throws — losing a log line must not fail an order. */
export async function logOrder(orderId: string, message: string, level: "info" | "warn" | "error" = "info", meta?: unknown) {
  try {
    await prisma.orderLog.create({
      data: { orderId, level, message: message.slice(0, 2000), meta: meta ? (meta as object) : undefined },
    });
  } catch (err) {
    // P2003: the order was deleted meanwhile
    const code = (err as { code?: string }).code;
    if (code !== "P2003") console.error("[worker] logOrder failed", (err as Error).message);
    return;
  }
  await publishProgress(orderId, { message });
}
