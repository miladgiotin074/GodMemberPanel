/**
 * Periodic housekeeping of the worker: reconciler (no live order without a
 * job), heartbeat, stale claims, stranded group memberships, expired cooldowns,
 * automatic health checks, retention, and the notification checks that need
 * the worker's view (lost accounts, stalled orders, low pool).
 */
import type { Worker } from "bullmq";
import { availabilityOf, NOW_UTC, prisma, pruneActivity, pruneMemory, releaseStaleClaims } from "@gmp/db";
import {
  ACCOUNT_PURGE_DAYS,
  LIVE_ORDER_STATUSES,
  LOCK_KEYS,
  STALE_CLAIM_MS,
  TERMINAL_ORDER_STATUSES,
} from "@gmp/shared";
import { redis } from "./lib/redis";
import { getSettings } from "./lib/settings";
import { logOrder } from "./lib/progress";
import { lockedAccounts } from "./lib/locks";
import { poolSnapshot } from "./lib/pool";
import { enqueueAccountHealth, hasLiveOrderJob, notify, scheduleGroupLeave, scheduleOrderRun } from "./lib/queue";
import { control } from "./engine/control";
import { reconcileCollections } from "./jobs/collect";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Every live order has exactly one job; orders whose job was lost get one again. */
export async function reconcileOrders(opts: { boot?: boolean } = {}) {
  const live = await prisma.order.findMany({
    where: { status: { in: LIVE_ORDER_STATUSES as never } },
    select: { id: true, status: true, priority: true, scheduledAt: true, waitUntil: true },
  });
  if (!live.length) return 0;
  await releaseStaleClaims(prisma, live.map((o) => o.id), STALE_CLAIM_MS / 1000);

  let fixed = 0;
  const now = Date.now();
  for (const o of live) {
    if (control.isActive(o.id)) continue;
    if (await redis.exists(LOCK_KEYS.order(o.id))) continue;
    if (await hasLiveOrderJob(o.id)) continue;
    const at =
      o.status === "SCHEDULED"
        ? (o.scheduledAt?.getTime() ?? now)
        : o.waitUntil && o.waitUntil.getTime() > now
          ? o.waitUntil.getTime()
          : now + 2_000;
    await scheduleOrderRun(o.id, Math.max(0, at - now), o.priority);
    if (o.status !== "SCHEDULED") {
      await logOrder(
        o.id,
        opts.boot ? "ورکر دوباره راه‌اندازی شد — سفارش به صف برگشت" : "سفارش بدون کار مانده بود — دوباره زمان‌بندی شد",
        "warn",
      );
    }
    fixed++;
  }
  if (fixed) console.log(`[worker] reconciler scheduled ${fixed} order(s)`);
  return fixed;
}

/**
 * The spam brakes (order / whole-pool stop) were removed: orders that were
 * waiting on one continue right away instead of sleeping until its end.
 */
export async function releaseBrakeWaits() {
  const rows = await prisma.order.findMany({
    where: { status: { in: ["PENDING", "QUEUED", "RUNNING"] }, waitCode: { in: ["BREAKER", "POOL_BREAKER"] } },
    select: { id: true, priority: true },
  });
  for (const o of rows) {
    await prisma.order.updateMany({ where: { id: o.id }, data: { waitCode: null, waitUntil: null } });
    await scheduleOrderRun(o.id, 1_000, o.priority);
  }
  await redis.del(LOCK_KEYS.breakerPool, LOCK_KEYS.breakerPoolUntil).catch(() => undefined);
  if (rows.length) console.log(`[worker] ${rows.length} order(s) released from a spam-brake wait`);
}

/** Accounts still inside a group they joined for an order, not in a turn right now → leave. */
async function sweepStrandedMemberships() {
  const settings = await getSettings();
  if (!settings.leaveAfterOrder) return;
  const rows = await prisma.orderAccount.findMany({
    where: {
      joinedByUs: true,
      leftAt: null,
      account: { status: { notIn: ["DEAD_SESSION", "BANNED"] } },
      // a turn that just joined is still running: give it time
      joinedAt: { lt: new Date(Date.now() - 15 * 60_000) },
    },
    select: { orderId: true, accountId: true, order: { select: { groupLink: true } } },
    take: 300,
  });
  if (!rows.length) return;
  const locked = await lockedAccounts(redis, [...new Set(rows.map((r) => r.accountId))]);
  for (const r of rows) {
    if (locked.has(r.accountId)) continue;
    await scheduleGroupLeave(r.orderId, { groupLink: r.order.groupLink, accountIds: [r.accountId], delayMs: 1_000 }).catch(() => undefined);
  }
}

/** Flood waits / cooldowns that are over: the account is ACTIVE again. */
async function sweepExpiredStatuses() {
  const now = new Date();
  await prisma.account.updateMany({
    where: { status: "FLOOD_WAIT", OR: [{ floodWaitUntil: null }, { floodWaitUntil: { lte: now } }] },
    data: { status: "ACTIVE", statusReason: null, floodWaitUntil: null },
  });
  await prisma.account.updateMany({
    where: { status: "COOLING", OR: [{ coolingUntil: null }, { coolingUntil: { lte: now } }] },
    data: { status: "ACTIVE", statusReason: null, coolingUntil: null },
  });
}

/** Accounts not checked for a while get a background health check (a few at a time). */
async function autoHealth() {
  const settings = await getSettings();
  if (!settings.autoHealthHours) return;
  const before = new Date(Date.now() - settings.autoHealthHours * HOUR);
  const rows = await prisma.account.findMany({
    where: {
      deletedAt: null,
      status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
      OR: [{ lastHealthAt: null }, { lastHealthAt: { lt: before } }],
    },
    orderBy: [{ lastHealthAt: { sort: "asc", nulls: "first" } }],
    select: { id: true },
    take: 60,
  });
  if (!rows.length) return;
  const locked = await lockedAccounts(redis, rows.map((r) => r.id));
  await enqueueAccountHealth(
    rows.filter((r) => !locked.has(r.id)).map((r) => r.id),
    { spreadMs: 3_000 },
  );
}

async function deleteInBatches(run: () => Promise<number>) {
  let total = 0;
  for (let i = 0; i < 200; i++) {
    const n = await run();
    total += n;
    if (n < 5_000) break;
  }
  return total;
}

/** Old history of finished orders, old activity / memory, purged soft-deleted accounts. */
async function retention() {
  const settings = await getSettings();
  const days = Math.max(7, settings.retentionDays);
  const terminal = TERMINAL_ORDER_STATUSES as string[];
  const results = await deleteInBatches(
    () => prisma.$executeRaw`
      DELETE FROM "InviteResult" WHERE "id" IN (
        SELECT r."id" FROM "InviteResult" r JOIN "Order" o ON o."id" = r."orderId"
        WHERE o."status"::text = ANY(${terminal}::text[]) AND o."finishedAt" < ${NOW_UTC} - (${days}::int * interval '1 day')
        LIMIT 5000)`,
  );
  const logs = await deleteInBatches(
    () => prisma.$executeRaw`
      DELETE FROM "OrderLog" WHERE "id" IN (
        SELECT l."id" FROM "OrderLog" l JOIN "Order" o ON o."id" = l."orderId"
        WHERE o."status"::text = ANY(${terminal}::text[]) AND o."finishedAt" < ${NOW_UTC} - (${days}::int * interval '1 day')
        LIMIT 5000)`,
  );
  const activity = await pruneActivity(prisma);
  const memory = await pruneMemory(prisma, { privacyDays: settings.memoryPrivacyDays, invalidDays: settings.memoryInvalidDays });
  const purged = await prisma.account.deleteMany({ where: { deletedAt: { lt: new Date(Date.now() - ACCOUNT_PURGE_DAYS * DAY) } } });
  const audit = await prisma.adminAction.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 365 * DAY) } } });
  if (results + logs + activity + memory + purged.count + audit.count) {
    console.log(
      `[worker] retention: ${results} results, ${logs} logs, ${activity} activity rows, ${memory} memory rows, ${purged.count} accounts, ${audit.count} audit rows removed`,
    );
  }
}

/** Lost accounts are reported in one message every few minutes. */
async function flushLostAccounts() {
  const res = await redis.multi().lrange(LOCK_KEYS.accountsLost, 0, 199).del(LOCK_KEYS.accountsLost).exec();
  const raw = (res?.[0]?.[1] as string[] | undefined) ?? [];
  if (!raw.length) return;
  const settings = await getSettings();
  if (!settings.notifyAccountsLost) return;
  const seen = new Set<string>();
  const accounts = raw
    .map((r) => {
      try {
        return JSON.parse(r) as { id: string; name: string; status: string; reason?: string | null };
      } catch {
        return null;
      }
    })
    .filter((a): a is NonNullable<typeof a> => Boolean(a && !seen.has(a.id) && seen.add(a.id)));
  if (accounts.length) await notify({ type: "ACCOUNTS_LOST", accounts });
}

/** Live orders without progress for a while → one notification per stall. */
async function checkStalledOrders() {
  const settings = await getSettings();
  if (!settings.notifyOrderStalled) return;
  const before = new Date(Date.now() - settings.stallHours * HOUR);
  const rows = await prisma.order.findMany({
    where: {
      status: { in: ["RUNNING", "QUEUED"] },
      OR: [{ waitCode: null }, { waitCode: { notIn: ["HOURS", "DAILY_CAP", "SCHEDULED"] } }],
      AND: [{ OR: [{ lastProgressAt: { lt: before } }, { lastProgressAt: null, startedAt: { lt: before } }] }],
    },
    select: { id: true, lastProgressAt: true, startedAt: true },
    take: 50,
  });
  for (const o of rows) {
    const since = (o.lastProgressAt ?? o.startedAt)?.getTime() ?? Date.now();
    const flag = await redis.set(LOCK_KEYS.notifyFlag(`stall:${o.id}:${since}`), "1", "EX", 7 * 24 * 3600, "NX");
    if (flag) await notify({ type: "ORDER_STALLED", orderId: o.id, hours: Math.round((Date.now() - since) / HOUR) });
  }
}

/** Ready accounts below the threshold → one notification until the pool recovers. */
async function checkPoolLow() {
  const settings = await getSettings();
  if (!settings.notifyPoolLow || settings.poolLowThreshold <= 0) return;
  const rows = await poolSnapshot();
  const now = new Date();
  const ready = rows.filter((r) => availabilityOf(r, settings, now).state === "ready").length;
  const flagKey = LOCK_KEYS.notifyFlag("pool-low");
  if (ready < settings.poolLowThreshold) {
    const first = await redis.set(flagKey, "1", "NX");
    if (first) await notify({ type: "POOL_LOW", ready, threshold: settings.poolLowThreshold });
  } else if (ready >= Math.max(settings.poolLowThreshold + 1, Math.ceil(settings.poolLowThreshold * 1.2))) {
    await redis.del(flagKey);
  }
}

function every(ms: number, name: string, fn: () => Promise<unknown>, opts: { now?: boolean } = {}) {
  let running = false;
  const tick = () => {
    if (running || control.draining) return;
    running = true;
    fn()
      .catch((err) => console.error(`[worker] ${name} failed`, (err as Error).message))
      .finally(() => {
        running = false;
      });
  };
  if (opts.now) tick();
  const t = setInterval(tick, ms);
  t.unref();
  return t;
}

export function startMaintenance(orderWorker: Worker) {
  const heartbeat = () =>
    redis.set(
      LOCK_KEYS.workerHeartbeat,
      JSON.stringify({ at: Date.now(), pid: process.pid, active: control.activeOrders().length }),
      "EX",
      120,
    );
  every(15_000, "heartbeat", heartbeat, { now: true });
  every(2 * 60_000, "reconciler", () => reconcileOrders());
  every(2 * 60_000, "collection reconciler", reconcileCollections, { now: true });
  every(10 * 60_000, "stranded memberships", sweepStrandedMemberships, { now: true });
  every(5 * 60_000, "expired statuses", sweepExpiredStatuses, { now: true });
  every(30 * 60_000, "auto health", autoHealth);
  every(6 * HOUR, "retention", retention, { now: true });
  every(5 * 60_000, "lost accounts", flushLostAccounts);
  every(10 * 60_000, "stalled orders", checkStalledOrders);
  every(5 * 60_000, "pool low", checkPoolLow);
  // Orders processed side by side follow the panel setting without a restart
  every(60_000, "order concurrency", async () => {
    const s = await getSettings();
    const n = Math.max(1, Math.min(100, s.orderConcurrency || 1));
    if (orderWorker.concurrency !== n) {
      orderWorker.concurrency = n;
      console.log(`[worker] order concurrency → ${n}`);
    }
  });
}
