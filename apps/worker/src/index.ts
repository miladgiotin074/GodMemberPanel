import { Worker } from "bullmq";
import {
  QUEUE_NAMES,
  type OrderJobPayload,
  type AccountHealthJobPayload,
} from "@gmp/shared";
import { config } from "./config";
import { createRedis } from "./lib/redis";
import { processOrder } from "./engine/invite";
import { processAccountHealth } from "./jobs/health";
import { logOrder } from "./lib/progress";
import { prisma } from "@gmp/db";

async function main() {
  const connection = createRedis();

  const orderWorker = new Worker<OrderJobPayload>(
    QUEUE_NAMES.ORDERS,
    async (job) => {
      const { orderId } = job.data;
      console.log(`[worker] processing order ${orderId}`);
      try {
        await processOrder(orderId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[worker] order ${orderId} failed`, err);
        await prisma.order.update({
          where: { id: orderId },
          data: {
            status: "FAILED",
            errorMessage: message.slice(0, 1000),
            finishedAt: new Date(),
          },
        });
        await logOrder(orderId, `Fatal worker error: ${message}`, "error");
        throw err;
      }
    },
    {
      connection,
      concurrency: config.concurrency,
      lockDuration: 600_000,
    },
  );

  const healthWorker = new Worker<AccountHealthJobPayload>(
    QUEUE_NAMES.ACCOUNT_HEALTH,
    async (job) => {
      await processAccountHealth(job.data.accountId);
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
  healthWorker.on("ready", () => console.log("[worker] health queue ready"));

  console.log(`[worker] started (concurrency=${config.concurrency})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
