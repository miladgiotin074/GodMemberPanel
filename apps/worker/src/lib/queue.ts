import { Queue } from "bullmq";
import { prisma } from "@gmp/db";
import {
  ACCOUNT_JOB_NAMES,
  ORDER_JOB_NAME,
  orderDedupId,
  QUEUE_NAMES,
  type AccountHealthJobPayload,
  type CollectJobPayload,
  type LeaveGroupJobPayload,
  type NotifyEvent,
  type OrderJobPayload,
} from "@gmp/shared";
import { createRedis } from "./redis";
import { getSettings } from "./settings";

const connection = createRedis();

export const ordersQueue = new Queue<OrderJobPayload>(QUEUE_NAMES.ORDERS, { connection });
export const healthQueue = new Queue<AccountHealthJobPayload>(QUEUE_NAMES.ACCOUNT_HEALTH, { connection });
export const leaveQueue = new Queue<LeaveGroupJobPayload>(QUEUE_NAMES.LEAVE, { connection });
export const notifyQueue = new Queue<NotifyEvent>(QUEUE_NAMES.NOTIFY, { connection });
export const collectQueue = new Queue<CollectJobPayload>(QUEUE_NAMES.COLLECT, { connection });

export async function closeQueues() {
  await Promise.allSettled([ordersQueue.close(), healthQueue.close(), leaveQueue.close(), notifyQueue.close(), collectQueue.close()]);
  await connection.quit().catch(() => undefined);
}

/**
 * The one way to (re)schedule an order: BullMQ deduplication keeps a single
 * job chain per order. A newer request replaces a delayed one; one made while
 * the order's round is running is stored and starts right after it.
 * priority: 1 high … 3 low (never 0 — unprioritized jobs would jump the queue).
 */
export async function scheduleOrderRun(orderId: string, delayMs: number, priority?: number | null) {
  let prio = priority;
  if (prio == null) {
    const row = await prisma.order.findUnique({ where: { id: orderId }, select: { priority: true } });
    prio = row?.priority ?? 2;
  }
  await ordersQueue.add(
    ORDER_JOB_NAME,
    { orderId },
    {
      delay: Math.max(0, Math.round(delayMs)),
      priority: Math.min(3, Math.max(1, Math.round(prio))),
      deduplication: { id: orderDedupId(orderId), replace: true, keepLastIfActive: true },
      removeOnComplete: 500,
      removeOnFail: 500,
      attempts: 1,
    },
  );
}

/** Is there a live job (waiting / delayed / active) for this order? Repairs a dangling dedup key. */
export async function hasLiveOrderJob(orderId: string) {
  const dedupId = orderDedupId(orderId);
  const jobId = await ordersQueue.getDeduplicationJobId(dedupId);
  if (!jobId) return false;
  const state = await ordersQueue.getJobState(jobId);
  if (["waiting", "delayed", "prioritized", "active", "waiting-children"].includes(state)) return true;
  // The key outlived its job (removed by hand, Redis restored…): every later add would be ignored
  await ordersQueue.removeDeduplicationKey(dedupId).catch(() => undefined);
  return false;
}

/** Drop the waiting / delayed job of an order (pause, cancel). The active one is cancelled via the control channel. */
export async function removePendingOrderJob(orderId: string) {
  const jobId = await ordersQueue.getDeduplicationJobId(orderDedupId(orderId));
  if (!jobId) return;
  const job = await ordersQueue.getJob(jobId);
  if (!job) return;
  const state = await job.getState();
  if (["waiting", "delayed", "prioritized"].includes(state)) await job.remove().catch(() => undefined);
}

/**
 * The order no longer needs (some of) its accounts: make every account that
 * joined the group for it and is still inside leave. Accounts that were members
 * before the order are never touched. Stable job ids: no duplicates.
 */
export async function scheduleGroupLeave(orderId: string, opts: { groupLink?: string; accountIds?: string[]; delayMs?: number } = {}) {
  const settings = await getSettings();
  if (!settings.leaveAfterOrder) return 0;
  let groupLink = opts.groupLink;
  let accountIds = opts.accountIds;
  if (!groupLink || !accountIds) {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { groupLink: true } });
    if (!order) return 0;
    groupLink = order.groupLink;
    if (!accountIds) {
      const rows = await prisma.orderAccount.findMany({
        where: { orderId, joinedByUs: true, leftAt: null },
        select: { accountId: true },
      });
      accountIds = rows.map((r) => r.accountId);
    }
  }
  if (!accountIds.length) return 0;
  await leaveQueue.addBulk(
    accountIds.map((accountId, i) => ({
      name: ACCOUNT_JOB_NAMES.LEAVE,
      data: { accountId, orderId, groupLink: groupLink! } satisfies LeaveGroupJobPayload,
      opts: {
        jobId: `leave-${orderId}-${accountId}`,
        delay: (opts.delayMs ?? 5_000) + i * 3_000,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 20,
        backoff: { type: "custom" },
      },
    })),
  );
  return accountIds.length;
}

export async function enqueueAccountHealth(accountIds: string[], opts: { spreadMs?: number } = {}) {
  if (!accountIds.length) return;
  await healthQueue.addBulk(
    accountIds.map((accountId, i) => ({
      name: ACCOUNT_JOB_NAMES.HEALTH,
      data: { accountId },
      opts: {
        jobId: `health-${accountId}`,
        delay: i * (opts.spreadMs ?? 400),
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 2,
        backoff: { type: "exponential", delay: 5000 },
        priority: 5,
      },
    })),
  );
}

export async function notify(event: NotifyEvent) {
  try {
    await notifyQueue.add(event.type, event, {
      removeOnComplete: 200,
      removeOnFail: 200,
      attempts: 8,
      backoff: { type: "exponential", delay: 30_000 },
    });
  } catch (err) {
    console.error("[worker] notify enqueue failed", (err as Error).message);
  }
}
