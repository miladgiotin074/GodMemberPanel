import { Worker } from "bullmq";
import {
  ACCOUNT_JOB_NAMES,
  QUEUE_NAMES,
  RUNNABLE_ORDER_STATUSES,
  type OrderJobPayload,
  type AccountHealthJobPayload,
  type LeaveGroupJobPayload,
} from "@gmp/shared";
import { prisma, pruneActivity } from "@gmp/db";
import { config } from "./config";
import { createRedis, redis } from "./lib/redis";
import { processOrder } from "./engine/invite";
import { processAccountHealth } from "./jobs/health";
import { processLeaveGroup } from "./jobs/leave";
import { logOrder, publishProgress } from "./lib/progress";
import { accountQueue, ordersQueue, requeueOrder, scheduleGroupLeave } from "./lib/queue";

/**
 * Orders left RUNNING/QUEUED without any job (worker crashed, job removed,
 * Redis flushed…) would hang forever — put them back in the queue on boot.
 */
async function recoverOrphanedOrders() {
  const orders = await prisma.order.findMany({
    where: { status: { in: ["RUNNING", "QUEUED", "PENDING"] } },
    select: { id: true },
  });
  if (!orders.length) return;
  const jobs = await ordersQueue.getJobs(["active", "waiting", "delayed", "prioritized"], 0, 5000);
  const covered = new Set(jobs.filter(Boolean).map((j) => j.data?.orderId));
  for (const order of orders) {
    if (covered.has(order.id)) continue;
    await prisma.order.update({ where: { id: order.id }, data: { status: "QUEUED" } });
    await requeueOrder(order.id, 2_000);
    await logOrder(order.id, "ورکر دوباره راه‌اندازی شد — سفارش به صف برگشت", "warn").catch(() => undefined);
    console.log(`[worker] recovered orphaned order ${order.id}`);
  }
}

async function main() {
  const orderWorker = new Worker<OrderJobPayload>(
    QUEUE_NAMES.ORDERS,
    async (job) => {
      const { orderId } = job.data;
      console.log(`[worker] processing order ${orderId} (job ${job.id})`);
      try {
        await processOrder(orderId, job.id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[worker] order ${orderId} failed`, err);
        // Never overwrite a pause/cancel the admin made meanwhile
        await prisma.order
          .updateMany({
            where: { id: orderId, status: { in: RUNNABLE_ORDER_STATUSES } },
            data: { status: "FAILED", errorMessage: message.slice(0, 1000), finishedAt: new Date() },
          })
          .catch(() => undefined);
        await prisma.orderTarget
          .updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING" } })
          .catch(() => undefined);
        await logOrder(orderId, `خطای داخلی ورکر: ${message}`, "error").catch(() => undefined);
        await scheduleGroupLeave(orderId).catch(() => undefined);
        await publishProgress(orderId).catch(() => undefined);
        throw err;
      }
    },
    {
      connection: createRedis(),
      concurrency: config.concurrency,
      // Long running jobs: keep the BullMQ lock alive well past one invite cycle
      lockDuration: 10 * 60_000,
      maxStalledCount: 3,
    },
  );

  const healthWorker = new Worker<AccountHealthJobPayload | LeaveGroupJobPayload>(
    QUEUE_NAMES.ACCOUNT_HEALTH,
    async (job) => {
      if (job.name === ACCOUNT_JOB_NAMES.LEAVE) {
        await processLeaveGroup(job.data as LeaveGroupJobPayload);
      } else {
        await processAccountHealth(job.data.accountId);
      }
    },
    {
      connection: createRedis(),
      concurrency: 3,
    },
  );

  orderWorker.on("ready", () => console.log("[worker] order queue ready"));
  orderWorker.on("failed", (job, err) => {
    console.error("[worker] order job failed", job?.id, err.message);
  });
  orderWorker.on("error", (err) => console.error("[worker] order worker error", err.message));
  healthWorker.on("ready", () => console.log("[worker] health queue ready"));
  healthWorker.on("error", (err) => console.error("[worker] health worker error", err.message));

  await recoverOrphanedOrders().catch((err) => console.error("[worker] recovery failed", err));

  // Activity older than a week is never needed for the rolling limits
  const prune = () =>
    pruneActivity(prisma)
      .then((n) => n && console.log(`[worker] pruned ${n} old activity rows`))
      .catch((err) => console.error("[worker] prune failed", err));
  void prune();
  const pruneTimer = setInterval(prune, 6 * 3600_000);
  pruneTimer.unref();

  console.log(
    `[worker] started (orders in parallel=${config.concurrency}; accounts per order come from the panel settings)`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} received — finishing current work`);
    const force = setTimeout(() => process.exit(1), 30_000);
    force.unref();
    try {
      // Jobs interrupted here are picked up again by recoverOrphanedOrders on next boot
      await Promise.allSettled([orderWorker.close(), healthWorker.close()]);
      await ordersQueue.close().catch(() => undefined);
      await accountQueue.close().catch(() => undefined);
      await redis.quit().catch(() => undefined);
      await prisma.$disconnect();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
