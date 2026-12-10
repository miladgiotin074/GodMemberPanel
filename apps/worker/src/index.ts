// Must be first: loads .env before anything reads process.env (Prisma pool settings)
import { config } from "./config";
import { Worker } from "bullmq";
import {
  ACCOUNT_JOB_NAMES,
  QUEUE_NAMES,
  type AccountHealthJobPayload,
  type CollectJobPayload,
  type LeaveGroupJobPayload,
  type OrderJobPayload,
} from "@gmp/shared";
import { prisma } from "@gmp/db";
import { createRedis, redis } from "./lib/redis";
import { getSettings } from "./lib/settings";
import { processOrderJob } from "./engine/order-run";
import { control } from "./engine/control";
import { processAccountHealth } from "./jobs/health";
import { leaveBackoff, processLeaveGroup } from "./jobs/leave";
import { processCollection } from "./jobs/collect";
import { closeQueues, ordersQueue } from "./lib/queue";
import { reconcileOrders, releaseBrakeWaits, startMaintenance } from "./maintenance";
import { runDataMigrations } from "./migrations";

/** Jobs queued by older versions (one job per enqueue) — the reconciler gives each order one chain again. */
async function removeLegacyOrderJobs() {
  const jobs = await ordersQueue.getJobs(["waiting", "delayed", "prioritized"], 0, 5000);
  let n = 0;
  for (const job of jobs) {
    if (job?.id && String(job.id).startsWith("order-")) {
      await job.remove().catch(() => undefined);
      n++;
    }
  }
  if (n) console.log(`[worker] removed ${n} order job(s) of the previous version`);
}

async function main() {
  try {
    await runDataMigrations();
  } catch (err) {
    // The worker still starts; the failed step runs again on the next boot
    console.error("[worker] data migration failed", err);
  }

  await control.start();
  const settings = await getSettings().catch(() => null);
  const concurrency = Math.max(1, Math.min(100, settings?.orderConcurrency || config.concurrency));

  const orderWorker = new Worker<OrderJobPayload>(
    QUEUE_NAMES.ORDERS,
    // Three parameters: BullMQ passes the AbortSignal (pause / cancel / drain) only to such processors
    async (job, _token, signal) => {
      await processOrderJob(job.data.orderId, String(job.id), signal);
    },
    {
      connection: createRedis(),
      concurrency,
      // Renewed automatically while the round runs; a crashed worker's job is picked up within ~2 min
      lockDuration: 90_000,
      stalledInterval: 30_000,
      maxStalledCount: 3,
    },
  );
  control.attach(orderWorker);

  // Health checks (and leave jobs queued by older versions)
  const healthWorker = new Worker<AccountHealthJobPayload | LeaveGroupJobPayload>(
    QUEUE_NAMES.ACCOUNT_HEALTH,
    async (job) => {
      if (job.name === ACCOUNT_JOB_NAMES.LEAVE) await processLeaveGroup(job.data as LeaveGroupJobPayload);
      else await processAccountHealth((job.data as AccountHealthJobPayload).accountId);
    },
    { connection: createRedis(), concurrency: 10, limiter: { max: 120, duration: 60_000 } },
  );

  const leaveWorker = new Worker<LeaveGroupJobPayload>(
    QUEUE_NAMES.LEAVE,
    async (job) => {
      await processLeaveGroup(job.data);
    },
    {
      connection: createRedis(),
      concurrency: 5,
      settings: { backoffStrategy: (attemptsMade: number) => leaveBackoff(attemptsMade) },
    },
  );

  // Target collection from group history (each one holds one account)
  const collectWorker = new Worker<CollectJobPayload>(
    QUEUE_NAMES.COLLECT,
    async (job, _token, signal) => {
      await processCollection(job.data.collectionId, signal);
    },
    { connection: createRedis(), concurrency: 3, lockDuration: 90_000, stalledInterval: 30_000, maxStalledCount: 3 },
  );
  collectWorker.on("error", (err) => console.error("[worker] collect worker error", err.message));

  orderWorker.on("ready", () => console.log("[worker] order queue ready"));
  orderWorker.on("failed", (job, err) => console.error("[worker] order job failed", job?.id, err.message));
  orderWorker.on("error", (err) => console.error("[worker] order worker error", err.message));
  healthWorker.on("error", (err) => console.error("[worker] health worker error", err.message));
  leaveWorker.on("error", (err) => console.error("[worker] leave worker error", err.message));
  leaveWorker.on("failed", (job, err) => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) console.warn(`[worker] leave gave up: ${job.id} — ${err.message}`);
  });

  await removeLegacyOrderJobs().catch((err) => console.error("[worker] legacy job cleanup failed", err));
  await releaseBrakeWaits().catch((err) => console.error("[worker] brake release failed", err));
  await reconcileOrders({ boot: true }).catch((err) => console.error("[worker] recovery failed", err));
  startMaintenance(orderWorker);

  console.log(`[worker] started (orders in parallel=${concurrency}; accounts per order come from the panel settings)`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} received — draining: turns stop after their current request, accounts leave the group`);
    const force = setTimeout(() => {
      console.error("[worker] drain took too long — exiting");
      process.exit(1);
    }, 100_000);
    force.unref();
    try {
      control.startDrain();
      // Waits for the running rounds, which are wrapping up now
      await Promise.allSettled([orderWorker.close(), healthWorker.close(), leaveWorker.close(), collectWorker.close()]);
      await closeQueues();
      await control.close();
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
