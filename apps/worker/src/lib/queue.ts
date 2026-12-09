import { Queue } from "bullmq";
import { QUEUE_NAMES, type OrderJobPayload } from "@gmp/shared";
import { createRedis } from "./redis";

const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, {
  connection: createRedis(),
});

export async function requeueOrder(orderId: string, delayMs: number) {
  await ordersQueue.add(
    "process-order",
    { orderId },
    {
      jobId: `order-${orderId}-retry-${Date.now()}`,
      delay: Math.max(delayMs, 1000),
      removeOnComplete: 100,
      removeOnFail: 200,
      attempts: 1,
    },
  );
}
