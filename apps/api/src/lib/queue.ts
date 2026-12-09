import { Queue } from "bullmq";
import { QUEUE_NAMES, type OrderJobPayload, type AccountHealthJobPayload } from "@gmp/shared";
import { createRedis } from "./redis";

const connection = createRedis();

export const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, { connection });
export const accountHealthQueue = new Queue<AccountHealthJobPayload>(QUEUE_NAMES.ACCOUNT_HEALTH, {
  connection,
});

export async function enqueueOrder(orderId: string, delayMs = 0) {
  const jobId = delayMs > 0 ? `order-${orderId}-retry-${Date.now()}` : `order-${orderId}`;
  // Remove stale same-id job if present (resume case)
  if (delayMs === 0) {
    try {
      const existing = await ordersQueue.getJob(`order-${orderId}`);
      if (existing) {
        const state = await existing.getState();
        if (state === "completed" || state === "failed") await existing.remove();
      }
    } catch {
      /* ignore */
    }
  }

  await ordersQueue.add(
    "process-order",
    { orderId },
    {
      jobId,
      delay: delayMs > 0 ? delayMs : undefined,
      removeOnComplete: 100,
      removeOnFail: 200,
      attempts: 1,
    },
  );
}

export async function enqueueAccountHealth(accountId: string) {
  await accountHealthQueue.add(
    "health-check",
    { accountId },
    {
      jobId: `health-${accountId}-${Date.now()}`,
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 2,
      backoff: { type: "exponential", delay: 5000 },
    },
  );
}
