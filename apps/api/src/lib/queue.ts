import { Queue } from "bullmq";
import { QUEUE_NAMES, type OrderJobPayload, type AccountHealthJobPayload } from "@gmp/shared";
import { createRedis } from "./redis";

const connection = createRedis();

export const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, { connection });
export const accountHealthQueue = new Queue<AccountHealthJobPayload>(QUEUE_NAMES.ACCOUNT_HEALTH, {
  connection,
});

/** Drop delayed / waiting retry jobs of an order (pause, cancel, delete, manual resume). */
export async function removePendingOrderJobs(orderId: string) {
  try {
    const jobs = await ordersQueue.getJobs(["delayed", "waiting", "prioritized"], 0, 1000);
    await Promise.all(
      jobs
        .filter((job) => job?.data?.orderId === orderId)
        .map((job) => job.remove().catch(() => undefined)),
    );
  } catch {
    /* best effort */
  }
}

export async function enqueueOrder(orderId: string) {
  await removePendingOrderJobs(orderId);
  // Unique id per enqueue: a stale "completed" job with a fixed id would make
  // BullMQ silently ignore the add. The worker holds an order lock, so two
  // jobs for the same order never run at the same time.
  await ordersQueue.add(
    "process-order",
    { orderId },
    {
      jobId: `order-${orderId}-${Date.now()}`,
      removeOnComplete: 200,
      removeOnFail: 200,
      attempts: 1,
    },
  );
}

export async function enqueueAccountHealth(accountIds: string | string[]) {
  const ids = Array.isArray(accountIds) ? accountIds : [accountIds];
  if (!ids.length) return;
  const now = Date.now();
  await accountHealthQueue.addBulk(
    ids.map((accountId, i) => ({
      name: "health-check",
      data: { accountId },
      opts: {
        jobId: `health-${accountId}-${now}`,
        // spread connections out a little instead of hammering the proxy
        delay: i * 400,
        removeOnComplete: 200,
        removeOnFail: 200,
        attempts: 2,
        backoff: { type: "exponential", delay: 5000 },
      },
    })),
  );
}
