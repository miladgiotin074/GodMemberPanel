import { REDIS_CHANNELS, type OrderProgressEvent, type OrderStatus } from "@gmp/shared";
import { prisma } from "@gmp/db";
import { redis } from "./redis";

export async function publishProgress(
  orderId: string,
  extras?: Partial<OrderProgressEvent> & { message?: string },
) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return;

  const event: OrderProgressEvent = {
    orderId,
    status: order.status as OrderStatus,
    successCount: order.successCount,
    failedCount: order.failedCount,
    skippedCount: order.skippedCount,
    totalTargets: order.totalTargets,
    message: extras?.message,
    at: new Date().toISOString(),
  };

  await redis.publish(REDIS_CHANNELS.ORDER_PROGRESS, JSON.stringify(event));
}

export async function logOrder(
  orderId: string,
  message: string,
  level: "info" | "warn" | "error" = "info",
  meta?: unknown,
) {
  await prisma.orderLog.create({
    data: {
      orderId,
      level,
      message: message.slice(0, 2000),
      meta: meta ? (meta as object) : undefined,
    },
  });
  await publishProgress(orderId, { message });
}
