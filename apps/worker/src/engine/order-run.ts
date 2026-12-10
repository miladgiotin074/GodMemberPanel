/**
 * One round of an order: check the gates (schedule, working hours, breakers,
 * daily cap), pick the accounts, run their turns, then decide what happens next
 * (finish, next round, or wait with a reason the panel can show).
 *
 * The order keeps one owner: the order lock (Redis) plus one BullMQ job chain.
 * Every status write is conditional, so an admin's pause / cancel always wins.
 */
import {
  applyMemory,
  getUsage,
  isTransientDbError,
  pendingByKind,
  perAccountCapacity,
  prisma,
  quotaBlock,
  recountOrder,
  releaseStaleClaims,
  remainingInvites,
  transitionOrder,
  USABLE_ACCOUNT_STATUSES,
  type Prisma,
} from "@gmp/db";
import {
  LOCK_KEYS,
  MT_ACCOUNT_SELECT,
  nextLocalHour,
  RUNNABLE_ORDER_STATUSES,
  STALE_CLAIM_MS,
  withinHours,
  type OrderStatus,
  type WaitCode,
} from "@gmp/shared";
import { getSettings } from "../lib/settings";
import { logOrder, publishProgress } from "../lib/progress";
import { abortReason, linkSignals, sleep } from "../lib/utils";
import { acquireOrderLock, lockedAccounts, releaseOrderLock, renewOrderLock } from "../lib/locks";
import { redis } from "../lib/redis";
import { notify, scheduleGroupLeave, scheduleOrderRun } from "../lib/queue";
import { attachMoreAccounts, hasUsableAccounts, nextAccountAvailableAt } from "../lib/pool";
import { runAccountTurn } from "./account-turn";
import { orderBreakerUntil, poolBreakerUntil } from "./breaker";
import { control } from "./control";
import {
  faTime,
  isMember,
  ORDER_SELECT,
  RoundCtx,
  STOP_MESSAGES,
  type OrderAccountRow,
  type OrderRow,
  type Settings,
} from "./context";

const RUNNABLE = RUNNABLE_ORDER_STATUSES as string[];
/** No new account turns start after this; running turns end naturally */
const ROUND_MS = 10 * 60_000;
/** An account that must join first should have at least this many invites left (else it waits) */
const MIN_BATCH_FOR_JOIN = 5;
/** Rounds in a row where accounts were available but nothing moved, before giving up */
const MAX_IDLE_RETRIES = 12;
/** Rounds in a row without any Telegram connection (proxy down) before giving up */
const MAX_NETWORK_RETRIES = 24;
/** Internal errors in a row before the order is failed */
const MAX_ERROR_STREAK = 10;
/** Accounts that left this group this recently are picked last (less join / leave churn) */
const RECENT_LEAVE_MS = 30 * 60_000;
const DAY = 24 * 3600_000;

const ORDER_ACCOUNT_INCLUDE = {
  account: {
    select: {
      id: true,
      phone: true,
      username: true,
      status: true,
      floodWaitUntil: true,
      coolingUntil: true,
      contactsBlockedUntil: true,
      lastUsedAt: true,
      deletedAt: true,
      ...MT_ACCOUNT_SELECT,
    },
  },
} as const;

async function loadOrderAccounts(orderId: string) {
  return (await prisma.orderAccount.findMany({
    where: { orderId, skipped: false, account: { deletedAt: null } },
    include: ORDER_ACCOUNT_INCLUDE,
    orderBy: { assignedAt: "asc" },
  })) as unknown as OrderAccountRow[];
}

/**
 * Attached accounts that could start right now, best first: accounts still
 * inside the group (their leave failed) need no join; accounts that just left
 * this group come last; then the ones with the most quota left, so each join is
 * worth a real batch of invites.
 */
async function readyAccounts(rows: OrderAccountRow[], settings: Settings, pending: { USERNAME: number; total: number }) {
  const now = new Date();
  const healthy = rows.filter(
    (oa) =>
      USABLE_ACCOUNT_STATUSES.includes(oa.account.status) &&
      !oa.account.deletedAt &&
      !(oa.account.floodWaitUntil && oa.account.floodWaitUntil > now) &&
      !(oa.account.coolingUntil && oa.account.coolingUntil > now) &&
      !(oa.restUntil && oa.restUntil > now),
  );
  if (!healthy.length) return [];
  const ids = healthy.map((oa) => oa.account.id);
  const [usage, locked] = await Promise.all([getUsage(prisma, ids, now), lockedAccounts(redis, ids)]);
  const phonesOk = (oa: OrderAccountRow) =>
    !(oa.account.contactsBlockedUntil && oa.account.contactsBlockedUntil > now) &&
    usage.get(oa.account.id)!.contacts24h < settings.maxContactImportsPerAccount24h;

  const scored = healthy
    .filter((oa) => !locked.has(oa.account.id))
    .filter((oa) => !quotaBlock(usage.get(oa.account.id)!, settings, { needsJoin: !isMember(oa) }))
    // Only phone numbers left: an account that may not import contacts has nothing to do
    .filter((oa) => pending.USERNAME > 0 || phonesOk(oa))
    .map((oa) => ({
      oa,
      member: isMember(oa),
      recent: Boolean(oa.leftAt && now.getTime() - oa.leftAt.getTime() < RECENT_LEAVE_MS),
      left: remainingInvites(usage.get(oa.account.id)!, settings),
    }))
    .sort(
      (a, b) =>
        Number(b.member) - Number(a.member) ||
        Number(a.recent) - Number(b.recent) ||
        b.left - a.left ||
        (a.oa.account.lastUsedAt?.getTime() ?? 0) - (b.oa.account.lastUsedAt?.getTime() ?? 0),
    );
  const minBatch = Math.min(MIN_BATCH_FOR_JOIN, pending.total);
  const worth = scored.filter((x) => x.member || x.left >= minBatch);
  return (worth.length ? worth : scored).map((x) => x.oa);
}

/** Wait with a reason: the order stays live, the panel shows why and until when. */
async function wait(ctx: RoundCtx, code: WaitCode, until: Date, log: string | null, extra: Prisma.OrderUpdateManyMutationInput = {}) {
  const changed = ctx.order.waitCode !== code;
  const ok = await transitionOrder(prisma, ctx.orderId, RUNNABLE, { waitCode: code, waitUntil: until, errorMessage: null, ...extra });
  if (!ok) return;
  ctx.order.waitCode = code;
  // Log only when the reason changes — not every check
  if (log && changed) await logOrder(ctx.orderId, log, "warn");
  else await publishProgress(ctx.orderId);
  await scheduleOrderRun(ctx.orderId, Math.max(until.getTime() - Date.now(), 1_000), ctx.order.priority);
}

async function finishOrder(orderId: string, status: "COMPLETED" | "FAILED", errorMessage: string | null, log: string) {
  const ok = await transitionOrder(prisma, orderId, RUNNABLE, {
    status,
    errorMessage,
    finishedAt: new Date(),
    waitCode: null,
    waitUntil: null,
    ...(status === "COMPLETED" ? { retryCount: 0 } : {}),
  });
  if (!ok) return;
  const counters = await recountOrder(prisma, orderId).catch(() => null);
  await logOrder(orderId, log, status === "COMPLETED" ? "info" : "error");
  await publishProgress(orderId, { counters });
  await scheduleGroupLeave(orderId).catch(() => undefined);
  await redis.del(LOCK_KEYS.errorStreak(orderId)).catch(() => undefined);
  await notify(status === "COMPLETED" ? { type: "ORDER_COMPLETED", orderId } : { type: "ORDER_FAILED", orderId, reason: errorMessage ?? undefined });
}

async function dailyCapUntil(orderId: string, cap: number) {
  const since = new Date(Date.now() - DAY);
  const adds = await prisma.accountActivity.count({ where: { orderId, kind: "ADD", createdAt: { gt: since } } });
  if (adds < cap) return { adds, until: null };
  const oldest = await prisma.accountActivity.findFirst({
    where: { orderId, kind: "ADD", createdAt: { gt: since } },
    orderBy: { createdAt: "asc" },
    skip: Math.max(0, adds - cap),
    select: { createdAt: true },
  });
  return { adds, until: new Date((oldest?.createdAt.getTime() ?? Date.now()) + DAY + 60_000) };
}

function memoryOptions(order: OrderRow, s: Settings) {
  return {
    groupRef: order.groupRef,
    skipMembers: !order.ignoreMemory && s.memorySkipMembers,
    privacyDays: order.ignoreMemory ? 0 : s.memoryPrivacyDays,
    invalidDays: order.ignoreMemory ? 0 : s.memoryInvalidDays,
  };
}

/** Nothing can start right now: fail when it never will, otherwise wait for the next account. */
async function noReadyAccounts(ctx: RoundCtx, rows: OrderAccountRow[], budget: number, pending: { USERNAME: number; PHONE: number; total: number }) {
  const { orderId } = ctx;
  if (!(await hasUsableAccounts())) {
    return finishOrder(orderId, "FAILED", "هیچ اکانت سالمی در استخر نیست", "هیچ اکانت سالمی در استخر نیست — سفارش متوقف شد");
  }
  const attachedTotal = await prisma.orderAccount.count({ where: { orderId } });
  const usableAttached = rows.filter((oa) => USABLE_ACCOUNT_STATUSES.includes(oa.account.status)).length;
  if (!usableAttached && attachedTotal >= budget) {
    return finishOrder(
      orderId,
      "FAILED",
      `هر ${budget} اکانت مجاز این سفارش کنار گذاشته شدند`,
      "سقف اکانت این سفارش پر شده و هیچ‌کدام قابل استفاده نیستند — تعداد اکانت سفارش را بیشتر کنید و تلاش مجدد بزنید",
    );
  }

  const now = Date.now();
  // Only phone numbers left and the accounts may not import contacts right now
  if (pending.USERNAME === 0 && rows.length) {
    const blocked = rows
      .map((oa) => oa.account.contactsBlockedUntil?.getTime() ?? 0)
      .filter((t) => t > now);
    if (blocked.length === rows.length) {
      const at = new Date(Math.min(...blocked) + 60_000);
      return wait(ctx, "CONTACTS_LIMIT", at, `فقط شماره باقی مانده و اکانت‌ها به سقف افزودن شماره رسیده‌اند — دوباره ${faTime(at, ctx.settings)}`);
    }
  }

  const ids = rows.map((oa) => oa.account.id);
  const busy = ids.length ? await lockedAccounts(redis, ids) : new Set<string>();
  if (busy.size && busy.size >= usableAttached) {
    const at = new Date(now + 45_000);
    return wait(ctx, "BUSY", at, "اکانت‌های این سفارش مشغول سفارش دیگری هستند — کمی بعد دوباره");
  }

  // Room for more accounts → any account of the pool counts; otherwise only this order's own
  const next = await nextAccountAvailableAt(attachedTotal < budget ? undefined : ids);
  const delayMs = next ? Math.min(Math.max(next.getTime() - now, 60_000), 30 * 60_000) : 15 * 60_000;
  const at = new Date(now + delayMs);
  return wait(ctx, "QUOTA", at, `همه اکانت‌ها در استراحت یا به سقف رسیده‌اند — بررسی دوباره حدود ${faTime(at, ctx.settings)}`);
}

/** Run the account turns with bounded parallelism. */
async function runTurns(ctx: RoundCtx, ready: OrderAccountRow[], concurrency: number) {
  const queue = [...ready];
  let noSlotStreak = 0;
  const runner = async () => {
    while (queue.length && !ctx.aborted && !ctx.stop) {
      if (Date.now() > ctx.deadline) break;
      const oa = queue.shift()!;
      try {
        if (await ctx.shouldStop()) break;
        // Targets all taken — don't even lock the remaining accounts
        if (!(await prisma.orderTarget.count({ where: { orderId: ctx.orderId, status: "PENDING" } }))) break;
        const before = ctx.stats.noSlot;
        await runAccountTurn(ctx, oa);
        if (ctx.stats.noSlot > before) {
          // Every global connection slot is taken: wait a little instead of running through the list
          if (++noSlotStreak >= 3 * concurrency) break;
          queue.unshift(oa);
          await sleep(10_000, ctx.signal);
        } else noSlotStreak = 0;
      } catch (err) {
        if (isTransientDbError(err)) {
          ctx.abort("db");
          break;
        }
        console.error(`[worker] turn of order ${ctx.orderId} failed`, err);
        await logOrder(ctx.orderId, `خطای داخلی در نوبت اکانت: ${(err as Error).message}`.slice(0, 500), "error");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ready.length)) }, runner));
}

async function afterAbort(ctx: RoundCtx, reason: string) {
  const { orderId } = ctx;
  switch (reason) {
    case "drain":
      // Shutdown: the next worker picks the order up a few seconds after it starts
      await scheduleOrderRun(orderId, 5_000, ctx.order.priority);
      return;
    case "lock":
      await logOrder(orderId, "قفل سفارش از دست رفت — دور بعد دوباره", "warn");
      await scheduleOrderRun(orderId, 20_000, ctx.order.priority);
      return;
    case "hours":
      // Working hours were edited: the next round checks the gates again
      await scheduleOrderRun(orderId, 1_000, ctx.order.priority);
      return;
    case "db":
      return wait(ctx, "DB", new Date(Date.now() + 60_000), "خطای موقت پایگاه داده — یک دقیقه بعد دوباره");
    case "breaker": {
      const until = (await orderBreakerUntil(orderId)) ?? new Date(Date.now() + ctx.settings.breakerOrderCooldownMin * 60_000);
      return wait(ctx, "BREAKER", until, null);
    }
    case "pool-breaker": {
      const until = (await poolBreakerUntil()) ?? new Date(Date.now() + ctx.settings.breakerPoolCooldownMin * 60_000);
      return wait(ctx, "POOL_BREAKER", until, null);
    }
    case "daily-cap": {
      const cap = ctx.order.dailyAddCap ?? 0;
      const { until } = await dailyCapUntil(orderId, cap);
      const at = until ?? new Date(Date.now() + 15 * 60_000);
      return wait(ctx, "DAILY_CAP", at, `سقف روزانه این سفارش (${cap} ادد) پر شد — ادامه از ${faTime(at, ctx.settings)}`);
    }
    default:
      // pause / cancel / delete / status changed by an admin — the API cleans up
      if (reason === "cancel") await scheduleGroupLeave(orderId).catch(() => undefined);
      await publishProgress(orderId);
  }
}

async function runRound(ctx: RoundCtx) {
  const { orderId, settings } = ctx;
  const order = ctx.order;
  const now = new Date();

  // Claims of turns that died with their worker (never a live turn's)
  await releaseStaleClaims(prisma, [orderId], STALE_CLAIM_MS / 1000);

  // ── gates
  if (!withinHours(order.activeFrom, order.activeTo, settings.timezone, now)) {
    const at = nextLocalHour(order.activeFrom ?? 0, settings.timezone, now);
    return wait(ctx, "HOURS", at, `خارج از ساعت کاری سفارش — شروع دوباره ${faTime(at, settings)}`);
  }
  const poolUntil = await poolBreakerUntil();
  if (poolUntil) return wait(ctx, "POOL_BREAKER", poolUntil, `کل استخر به خاطر محدودیت اسپم تا ${faTime(poolUntil, settings)} صبر می‌کند`);
  const orderUntil = await orderBreakerUntil(orderId);
  if (orderUntil) return wait(ctx, "BREAKER", orderUntil, `سفارش به خاطر محدودیت اسپم تا ${faTime(orderUntil, settings)} صبر می‌کند`);
  if (order.dailyAddCap) {
    const { adds, until } = await dailyCapUntil(orderId, order.dailyAddCap);
    if (until) return wait(ctx, "DAILY_CAP", until, `سقف روزانه این سفارش پر است — ادامه از ${faTime(until, settings)}`);
    ctx.addsLeft = order.dailyAddCap - adds;
  }

  // ── memory known from an earlier round / order
  if (order.groupRef && !order.memoryAppliedAt) {
    const res = await applyMemory(prisma, orderId, { ...memoryOptions(order, settings), markApplied: true });
    order.memoryAppliedAt = new Date();
    const total = res.BLACKLISTED + res.KNOWN_MEMBER + res.KNOWN_PRIVACY + res.KNOWN_INVALID;
    if (total) await logOrder(orderId, `حافظه: ${total} هدف رد شد (از قبل عضو: ${res.KNOWN_MEMBER}، لیست سیاه: ${res.BLACKLISTED})`);
  }

  const pending = await pendingByKind(prisma, orderId);
  if (pending.total === 0) {
    const claimed = await prisma.orderTarget.count({ where: { orderId, status: "CLAIMED" } });
    // A turn of a lost round may still hold targets: wait for it (or for its claims to go stale)
    if (claimed > 0) return wait(ctx, "BUSY", new Date(Date.now() + 60_000), null);
    return finishOrder(orderId, "COMPLETED", null, "هدفی باقی نمانده — سفارش تمام شد");
  }

  // ── how many accounts should work at once: as few as the workload needs
  const budget = Math.min(order.maxAccounts || settings.maxAccountsPerOrder, settings.maxAccountsPerOrder);
  // One turn = at most invitesPerTurn invites, then the account leaves
  const capacity = Math.max(1, Math.min(perAccountCapacity(settings), order.invitesPerTurn ?? settings.invitesPerTurn));
  const parallelCap = Math.max(1, Math.min(order.parallelAccounts ?? settings.parallelAccountsPerOrder, settings.maxConcurrentAccountsGlobal));
  const wanted = Math.max(1, Math.min(parallelCap, Math.ceil(pending.total / capacity)));

  let rows = await loadOrderAccounts(orderId);
  let ready = await readyAccounts(rows, settings, pending);
  if (ready.length < wanted) {
    const added = await attachMoreAccounts(orderId, wanted - ready.length, budget);
    if (added > 0) {
      rows = await loadOrderAccounts(orderId);
      ready = await readyAccounts(rows, settings, pending);
      await logOrder(orderId, `${added} اکانت آزاد به سفارش اضافه شد`);
    }
  }
  if (!ready.length) return noReadyAccounts(ctx, rows, budget, pending);

  const started = await transitionOrder(prisma, orderId, RUNNABLE, { status: "RUNNING", errorMessage: null, waitCode: null, waitUntil: null });
  if (!started) return;
  if (!order.startedAt) await prisma.order.updateMany({ where: { id: orderId, startedAt: null }, data: { startedAt: new Date() } });
  ctx.order.waitCode = null;
  await logOrder(orderId, `دور جدید: ${pending.total} هدف در انتظار — ${Math.min(wanted, ready.length)} اکانت هم‌زمان`);

  await runTurns(ctx, ready, Math.min(wanted, ready.length));

  // ── what next
  if (ctx.stop) {
    const text = `${STOP_MESSAGES[ctx.stop.reason]} — ${ctx.stop.message}`.slice(0, 1000);
    return finishOrder(orderId, "FAILED", text, text);
  }
  const reason = abortReason(ctx.signal);
  if (reason) return afterAbort(ctx, reason);

  const latest = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, retryCount: true } });
  if (!latest || !RUNNABLE.includes(latest.status)) return;

  const left = await pendingByKind(prisma, orderId);
  const claimed = await prisma.orderTarget.count({ where: { orderId, status: "CLAIMED" } });
  if (left.total === 0 && claimed === 0) {
    return finishOrder(orderId, "COMPLETED", null, "سفارش با موفقیت تمام شد ✅");
  }

  if (ctx.stats.processed > 0) {
    // Progress — go straight on with the accounts that are still fresh
    await transitionOrder(prisma, orderId, RUNNABLE, { retryCount: 0, waitCode: null, waitUntil: null });
    await scheduleOrderRun(orderId, 3_000, order.priority);
    return;
  }

  const s = ctx.stats;
  if (s.connected === 0 && s.networkFailures === 0) {
    // No account even got to connect: busy in another order or all global slots taken — just wait
    const at = new Date(Date.now() + 45_000);
    return wait(ctx, "BUSY", at, "اکانت‌ها مشغول سفارش دیگری هستند یا ظرفیت اتصال هم‌زمان پر است — کمی بعد دوباره");
  }

  const idle = (latest.retryCount || 0) + 1;
  if (s.networkFailures > 0 && s.connected === 0) {
    if (idle > MAX_NETWORK_RETRIES) {
      return finishOrder(
        orderId,
        "FAILED",
        `${left.total} هدف باقی ماند — اتصال به تلگرام برقرار نشد (پروکسی را بررسی کنید)`,
        `بعد از ${MAX_NETWORK_RETRIES} تلاش اتصال برقرار نشد`,
      );
    }
    // 1, 2, 4 … up to 15 minutes
    const delayMs = Math.min(60_000 * 2 ** Math.min(idle - 1, 4), 15 * 60_000);
    return wait(ctx, "NETWORK", new Date(Date.now() + delayMs), `اتصال به تلگرام برقرار نشد — تلاش دوباره حدود ${Math.round(delayMs / 60_000)} دقیقه دیگر`, {
      retryCount: idle,
    });
  }

  if (idle > MAX_IDLE_RETRIES) {
    return finishOrder(
      orderId,
      "FAILED",
      `${left.total} هدف باقی ماند — اکانت‌ها نتوانستند پیشرفت کنند (رویدادها را ببینید)`,
      `بعد از ${MAX_IDLE_RETRIES} دور بدون پیشرفت متوقف شد`,
    );
  }
  return wait(ctx, "IDLE", new Date(Date.now() + 60_000), `${left.total} هدف باقی‌مانده — دور بعد حدود ۱ دقیقه دیگر`, { retryCount: idle });
}

function isRedisDown(err: unknown) {
  const e = err as { name?: string; message?: string; code?: string } | null;
  return Boolean(
    e &&
      (e.name === "MaxRetriesPerRequestError" ||
        /Connection is closed|ECONNREFUSED|ETIMEDOUT|ECONNRESET|Stream isn't writeable/i.test(`${e.message ?? ""} ${e.code ?? ""}`)),
  );
}

/** A round crashed: database / Redis blips retry with backoff, other errors count toward a limit. */
async function handleRoundError(orderId: string, priority: number, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const n = await redis
    .multi()
    .incr(LOCK_KEYS.errorStreak(orderId))
    .expire(LOCK_KEYS.errorStreak(orderId), 3600)
    .exec()
    .then((r) => Number(r?.[0]?.[1] ?? 1))
    .catch(() => 1);

  if (isTransientDbError(err) || isRedisDown(err)) {
    const delay = Math.min(30_000 * 2 ** Math.min(n - 1, 4), 5 * 60_000);
    console.warn(`[worker] order ${orderId}: temporary error, retry in ${delay / 1000}s — ${message}`);
    await prisma.order
      .updateMany({ where: { id: orderId, status: { in: RUNNABLE as never } }, data: { waitCode: "DB", waitUntil: new Date(Date.now() + delay) } })
      .catch(() => undefined);
    // If Redis itself is down this fails too — the reconciler re-schedules the order later
    await scheduleOrderRun(orderId, delay, priority).catch(() => undefined);
    return;
  }

  console.error(`[worker] order ${orderId} round failed`, err);
  await logOrder(orderId, `خطای داخلی ورکر: ${message}`.slice(0, 1000), "error");
  if (n >= MAX_ERROR_STREAK) {
    await finishOrder(orderId, "FAILED", `خطای داخلی تکراری: ${message}`.slice(0, 1000), `بعد از ${MAX_ERROR_STREAK} خطای پیاپی متوقف شد`).catch(
      () => undefined,
    );
    return;
  }
  await prisma.order
    .updateMany({ where: { id: orderId, status: { in: RUNNABLE as never } }, data: { waitCode: "ERROR", waitUntil: new Date(Date.now() + 60_000) } })
    .catch(() => undefined);
  await scheduleOrderRun(orderId, 60_000, priority).catch(() => undefined);
}

/**
 * Process one job of an order. Never throws: the job always completes, so a
 * next run stored meanwhile (BullMQ keepLastIfActive) is created right after.
 */
export async function processOrderJob(orderId: string, jobId: string, jobSignal?: AbortSignal) {
  if (control.draining) {
    await scheduleOrderRun(orderId, 5_000).catch(() => undefined);
    return;
  }
  let order: OrderRow | null;
  try {
    order = (await prisma.order.findUnique({ where: { id: orderId }, select: ORDER_SELECT })) as OrderRow | null;
  } catch (err) {
    return handleRoundError(orderId, 2, err);
  }
  if (!order) return;

  if (order.status === "SCHEDULED") {
    const at = order.scheduledAt?.getTime() ?? 0;
    if (at > Date.now() + 1_000) {
      await scheduleOrderRun(orderId, at - Date.now(), order.priority).catch(() => undefined);
      return;
    }
    const ok = await transitionOrder(prisma, orderId, ["SCHEDULED"], { status: "QUEUED", waitCode: null, waitUntil: null });
    if (!ok) return;
    order.status = "QUEUED";
    await logOrder(orderId, "زمان شروع رسید — سفارش شروع شد");
  }
  if (!RUNNABLE.includes(order.status as OrderStatus)) return;

  const lockToken = await acquireOrderLock(redis, orderId).catch(() => null);
  if (!lockToken) {
    // Another round of this order is still running (or ending) somewhere
    await scheduleOrderRun(orderId, 20_000, order.priority).catch(() => undefined);
    return;
  }

  const linked = linkSignals(jobSignal, control.drain.signal);
  let ctx: RoundCtx | null = null;
  const lockTimer = setInterval(() => {
    void renewOrderLock(redis, orderId, lockToken)
      .then((ok) => {
        if (!ok) linked.controller.abort("lock");
      })
      .catch(() => undefined);
  }, 45_000);
  control.register(orderId, jobId);
  const offEdit = control.on(orderId, (msg) => {
    // Priority / overrides changed: picked up by the next round (a running turn is not interrupted)
    if (msg.action === "edit" && ctx) void reloadOptions(ctx);
  });

  try {
    const settings = await getSettings();
    ctx = new RoundCtx(order, settings, linked.controller, ROUND_MS);
    await runRound(ctx);
    await redis.del(LOCK_KEYS.errorStreak(orderId)).catch(() => undefined);
  } catch (err) {
    await handleRoundError(orderId, order.priority, err);
  } finally {
    clearInterval(lockTimer);
    offEdit();
    control.unregister(orderId, jobId);
    linked.dispose();
    await releaseOrderLock(redis, orderId, lockToken).catch(() => undefined);
  }
}

async function reloadOptions(ctx: RoundCtx) {
  try {
    const fresh = (await prisma.order.findUnique({ where: { id: ctx.orderId }, select: ORDER_SELECT })) as OrderRow | null;
    if (!fresh) return;
    // Keep what this round learned (group identity, memory)
    ctx.order = { ...fresh, groupRef: ctx.order.groupRef ?? fresh.groupRef, memoryAppliedAt: ctx.order.memoryAppliedAt ?? fresh.memoryAppliedAt };
    // Outside the new working hours → stop starting turns; the round re-checks the gates
    if (!withinHours(fresh.activeFrom, fresh.activeTo, ctx.settings.timezone)) ctx.abort("hours");
  } catch {
    /* next round reads them anyway */
  }
}
