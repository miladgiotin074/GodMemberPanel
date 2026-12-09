import { Queue } from "bullmq";
import { prisma } from "@gmp/db";
import {
  ACCOUNT_JOB_NAMES,
  QUEUE_NAMES,
  type AccountHealthJobPayload,
  type LeaveGroupJobPayload,
  type OrderJobPayload,
} from "@gmp/shared";
import { createRedis } from "./redis";
import { getSettings } from "./settings";

const connection = createRedis();

export const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, { connection });
export const accountHealthQueue = new Queue<AccountHealthJobPayload | LeaveGroupJobPayload>(QUEUE_NAMES.ACCOUNT_HEALTH, {
  connection,
});

/** Accounts that joined the order's group for it and are still inside. */
export async function joinedAccountsOf(orderId: string) {
  const rows = await prisma.orderAccount.findMany({
    where: { orderId, joinedByUs: true, joinedAt: { not: null }, leftAt: null },
    select: { accountId: true },
  });
  return rows.map((r) => r.accountId);
}

/** Make those accounts leave the group (skipped when "leave after order" is off). */
export async function scheduleGroupLeave(orderId: string, groupLink: string, accountIds: string[]) {
  if (!accountIds.length) return 0;
  const settings = await getSettings();
  if (!settings.leaveAfterOrder) return 0;
  const now = Date.now();
  await accountHealthQueue.addBulk(
    accountIds.map((accountId, i) => ({
      name: ACCOUNT_JOB_NAMES.LEAVE,
      data: { accountId, orderId, groupLink },
      opts: {
        jobId: `leave-${orderId}-${accountId}-${now}`,
        delay: 5_000 + i * 3_000,
        removeOnComplete: 200,
        removeOnFail: 200,
        attempts: 6,
        backoff: { type: "exponential", delay: 60_000 },
      },
    })),
  );
  return accountIds.length;
}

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
      name: ACCOUNT_JOB_NAMES.HEALTH,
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
