import { Queue } from "bullmq";
import { prisma } from "@gmp/db";
import { ACCOUNT_JOB_NAMES, QUEUE_NAMES, type LeaveGroupJobPayload, type OrderJobPayload } from "@gmp/shared";
import { createRedis } from "./redis";
import { getSettings } from "./settings";

const connection = createRedis();

export const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, { connection });
export const accountQueue = new Queue(QUEUE_NAMES.ACCOUNT_HEALTH, { connection });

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

/**
 * The order no longer needs its accounts: make every account that joined the
 * group for it (and is still inside) leave. Accounts that were members before
 * the order are never touched.
 */
export async function scheduleGroupLeave(orderId: string, opts: { groupLink?: string; accountIds?: string[] } = {}) {
  const settings = await getSettings();
  if (!settings.leaveAfterOrder) return 0;
  let groupLink = opts.groupLink;
  let accountIds = opts.accountIds;
  if (!groupLink || !accountIds) {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { groupLink: true } });
    if (!order) return 0;
    groupLink = order.groupLink;
    const rows = await prisma.orderAccount.findMany({
      where: { orderId, joinedByUs: true, joinedAt: { not: null }, leftAt: null },
      select: { accountId: true },
    });
    accountIds = rows.map((r) => r.accountId);
  }
  if (!accountIds.length) return 0;
  const now = Date.now();
  await accountQueue.addBulk(
    accountIds.map((accountId, i) => ({
      name: ACCOUNT_JOB_NAMES.LEAVE,
      data: { accountId, orderId, groupLink } satisfies LeaveGroupJobPayload,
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
