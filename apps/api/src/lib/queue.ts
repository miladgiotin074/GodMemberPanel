import { Queue } from "bullmq";
import { prisma } from "@gmp/db";
import {
  ACCOUNT_JOB_NAMES,
  ORDER_JOB_NAME,
  orderDedupId,
  QUEUE_NAMES,
  REDIS_CHANNELS,
  type AccountHealthJobPayload,
  type CollectJobPayload,
  type ControlAction,
  type LeaveGroupJobPayload,
  type NotifyEvent,
  type OrderJobPayload,
} from "@gmp/shared";
import { createRedis, redis } from "./redis";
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
 * Same as the worker's: one job chain per order (BullMQ deduplication). A newer
 * request replaces a delayed one; one made while a round runs starts after it.
 */
export async function scheduleOrderRun(orderId: string, delayMs = 0, priority?: number | null) {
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

/** Drop the waiting / delayed job of an order (the running one is stopped through the control channel). */
export async function removePendingOrderJob(orderId: string) {
  try {
    const jobId = await ordersQueue.getDeduplicationJobId(orderDedupId(orderId));
    if (!jobId) return;
    const job = await ordersQueue.getJob(jobId);
    if (!job) {
      await ordersQueue.removeDeduplicationKey(orderDedupId(orderId)).catch(() => undefined);
      return;
    }
    const state = await job.getState();
    if (["waiting", "delayed", "prioritized"].includes(state)) await job.remove().catch(() => undefined);
  } catch {
    /* best effort — a run of a paused order ends at once */
  }
}

/** Tell the worker (within ~1 s) that an admin changed the order. */
export async function publishControl(orderId: string, action: ControlAction) {
  await redis.publish(REDIS_CHANNELS.ORDER_CONTROL, JSON.stringify({ orderId, action })).catch(() => undefined);
}

export type JoinedAccount = { accountId: string; accessHash: string | null };

/** Accounts that joined the order's group for it and are still inside. */
export async function joinedAccountsOf(orderId: string): Promise<JoinedAccount[]> {
  const rows = await prisma.orderAccount.findMany({
    where: { orderId, joinedByUs: true, leftAt: null },
    select: { accountId: true, groupAccessHash: true },
  });
  return rows.map((r) => ({ accountId: r.accountId, accessHash: r.groupAccessHash }));
}

/**
 * Make those accounts leave the group (skipped when "leave after order" is off).
 * Stable ids: no duplicates. groupRef + access hashes let the job leave even
 * after the order row is deleted.
 */
export async function scheduleGroupLeave(orderId: string, groupLink: string, accounts: JoinedAccount[], groupRef?: string | null) {
  if (!accounts.length) return 0;
  const settings = await getSettings();
  if (!settings.leaveAfterOrder) return 0;
  await leaveQueue.addBulk(
    accounts.map(({ accountId, accessHash }, i) => ({
      name: ACCOUNT_JOB_NAMES.LEAVE,
      data: { accountId, orderId, groupLink, groupRef: groupRef ?? null, accessHash },
      opts: {
        jobId: `leave-${orderId}-${accountId}`,
        delay: 5_000 + i * 3_000,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 20,
        backoff: { type: "custom" },
      },
    })),
  );
  return accounts.length;
}

export async function enqueueAccountHealth(accountIds: string | string[]) {
  const ids = Array.isArray(accountIds) ? accountIds : [accountIds];
  if (!ids.length) return;
  for (let i = 0; i < ids.length; i += 1000) {
    await healthQueue.addBulk(
      ids.slice(i, i + 1000).map((accountId, j) => ({
        name: ACCOUNT_JOB_NAMES.HEALTH,
        data: { accountId },
        opts: {
          // Stable id: clicking "check" again while one is queued adds nothing
          jobId: `health-${accountId}`,
          // spread connections out a little instead of hammering the proxy
          delay: (i + j) * 400,
          removeOnComplete: true,
          removeOnFail: true,
          attempts: 2,
          backoff: { type: "exponential", delay: 5000 },
        },
      })),
    );
  }
}

export async function notify(event: NotifyEvent) {
  try {
    await notifyQueue.add(event.type, event, {
      removeOnComplete: 200,
      removeOnFail: 200,
      attempts: 8,
      backoff: { type: "exponential", delay: 30_000 },
    });
  } catch {
    /* notifications are best effort */
  }
}
