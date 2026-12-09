import { Queue } from "bullmq";
import { QUEUE_NAMES, type OrderJobPayload } from "@gmp/shared";
import { createRedis } from "./redis";

export const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, {
  connection: createRedis(),
});

/** Is another (not yet running) job already scheduled for this order? */
export async function hasScheduledJob(orderId: string, exceptJobId?: string) {
  const jobs = await ordersQueue.getJobs(["delayed", "waiting", "prioritized"], 0, 1000);
  return jobs.some((j) => j && j.data?.orderId === orderId && j.id !== exceptJobId);
}

export async function requeueOrder(orderId: string, delayMs: number) {
  await ordersQueue.add(
    "process-order",
    { orderId },
    {
      jobId: `order-${orderId}-retry-${Date.now()}`,
      delay: Math.max(delayMs, 1000),
      removeOnComplete: 200,
      removeOnFail: 200,
      attempts: 1,
    },
  );
}
