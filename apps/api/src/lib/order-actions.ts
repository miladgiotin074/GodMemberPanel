/**
 * Admin actions on orders, shared by the single and the bulk endpoints. Every
 * status change is conditional (it only applies from the expected states) and
 * is published on the control channel, so a running round stops within ~1 s.
 */
import { prisma, recountOrder, transitionOrder } from "@gmp/db";
import { LOCK_KEYS, RUNNABLE_ORDER_STATUSES, TERMINAL_ORDER_STATUSES } from "@gmp/shared";
import { redis } from "./redis";
import { HttpError } from "./errors";
import {
  joinedAccountsOf,
  publishControl,
  removePendingOrderJob,
  scheduleGroupLeave,
  scheduleOrderRun,
} from "./queue";
import { accountsWantedFor, pickAccountsForOrder } from "./accounts";
import { getSettings } from "./settings";

/** A round still holds the order (it is stopping right now). */
export async function orderLocked(orderId: string) {
  return (await redis.exists(LOCK_KEYS.order(orderId)).catch(() => 0)) > 0;
}

async function stateError(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!order) return new HttpError(404, "NOT_FOUND");
  return new HttpError(409, "ORDER_STATE", undefined, { status: order.status });
}

async function log(orderId: string, message: string, level: "info" | "warn" = "info") {
  await prisma.orderLog.create({ data: { orderId, level, message } }).catch(() => undefined);
}

export async function pauseOrder(orderId: string) {
  const ok = await transitionOrder(prisma, orderId, [...RUNNABLE_ORDER_STATUSES, "SCHEDULED"], { status: "PAUSED", waitCode: null, waitUntil: null });
  if (!ok) throw await stateError(orderId);
  await removePendingOrderJob(orderId);
  await publishControl(orderId, "pause");
  await log(orderId, "سفارش توسط ادمین متوقف شد", "warn");
}

export async function resumeOrder(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { scheduledAt: true, priority: true } });
  if (!order) throw new HttpError(404, "NOT_FOUND");
  const future = order.scheduledAt && order.scheduledAt.getTime() > Date.now();
  const ok = await transitionOrder(prisma, orderId, ["PAUSED"], {
    status: future ? "SCHEDULED" : "QUEUED",
    errorMessage: null,
    waitCode: null,
    waitUntil: null,
    retryCount: 0,
  });
  if (!ok) throw await stateError(orderId);
  await scheduleOrderRun(orderId, future ? order.scheduledAt!.getTime() - Date.now() : 0, order.priority);
  await publishControl(orderId, "resume");
  await log(orderId, "سفارش توسط ادمین ادامه داده شد");
}

export async function cancelOrder(orderId: string) {
  const ok = await transitionOrder(prisma, orderId, [...RUNNABLE_ORDER_STATUSES, "SCHEDULED", "PAUSED", "FAILED"], {
    status: "CANCELLED",
    finishedAt: new Date(),
    waitCode: null,
    waitUntil: null,
  });
  if (!ok) throw await stateError(orderId);
  await removePendingOrderJob(orderId);
  await publishControl(orderId, "cancel");
  // Accounts resting inside the group leave it (a running turn leaves on its own)
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { groupLink: true, groupRef: true } });
  if (order) await scheduleGroupLeave(orderId, order.groupLink, await joinedAccountsOf(orderId), order.groupRef).catch(() => undefined);
  await log(orderId, "سفارش توسط ادمین لغو شد", "warn");
}

export async function deleteOrder(orderId: string) {
  if (await orderLocked(orderId)) throw new HttpError(409, "ORDER_STOPPING");
  // Remember who is still inside the group before the rows disappear
  const before = await prisma.order.findUnique({ where: { id: orderId }, select: { groupLink: true, groupRef: true } });
  if (!before) throw new HttpError(404, "NOT_FOUND");
  const stillJoined = await joinedAccountsOf(orderId);
  const res = await prisma.order.deleteMany({ where: { id: orderId, status: { in: TERMINAL_ORDER_STATUSES as never } } });
  if (!res.count) throw await stateError(orderId);
  await removePendingOrderJob(orderId);
  await publishControl(orderId, "delete");
  await scheduleGroupLeave(orderId, before.groupLink, stillJoined, before.groupRef).catch(() => undefined);
}

/** Run a failed / cancelled / finished order again for whatever is still open. */
export async function retryOrder(orderId: string, opts: { includeFailed?: boolean }) {
  if (await orderLocked(orderId)) throw new HttpError(409, "ORDER_STOPPING");
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new HttpError(404, "NOT_FOUND");

  const settings = await getSettings();
  const result = await prisma.$transaction(
    async (tx) => {
      // The status check happens here, atomically: two clicks cannot both retry
      const moved = await transitionOrder(tx, orderId, TERMINAL_ORDER_STATUSES, {
        status: "QUEUED",
        retryCount: 0,
        errorMessage: null,
        finishedAt: null,
        waitCode: null,
        waitUntil: null,
      });
      if (!moved) throw new HttpError(409, "ORDER_STATE", undefined, { status: order.status });

      let reopened = 0;
      if (opts.includeFailed) {
        // Failures another account might overcome; memory skips and privacy stay as they are
        const r = await tx.orderTarget.updateMany({
          where: { orderId, status: { in: ["FAILED", "FLOOD"] } },
          data: { status: "PENDING", doneAt: null },
        });
        reopened = r.count;
      }
      // No round runs (no order lock): every claim is a leftover
      await tx.orderTarget.updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING", claimedBy: null, claimedAt: null } });
      // A fresh start for every open target (tries without a result are counted again)
      await tx.orderTarget.updateMany({ where: { orderId, status: "PENDING" }, data: { attempts: 0, transientCount: 0 } });
      const pending = await tx.orderTarget.count({ where: { orderId, status: "PENDING" } });
      if (!pending) throw new HttpError(409, "NOTHING_TO_RETRY");

      await recountOrder(tx, orderId);
      // Give accounts another chance unless they can never work on this group
      await tx.orderAccount.updateMany({
        where: {
          orderId,
          NOT: [{ skipReason: { startsWith: "NO_INVITE_RIGHTS" } }, { skipReason: { startsWith: "JOIN_FAILED" } }],
        },
        data: { skipped: false, skipReason: null, restUntil: null, failStreak: 0 },
      });
      await tx.orderLog.create({ data: { orderId, level: "info", message: `تلاش مجدد توسط ادمین (${pending} هدف باقی‌مانده)` } });
      return { pending, reopened };
    },
    { timeout: 60_000 },
  );

  const existing = await prisma.orderAccount.findMany({ where: { orderId }, select: { accountId: true, skipped: true } });
  const usable = existing.filter((e) => !e.skipped).length;
  const budget = Math.min(settings.maxAccountsPerOrder, order.maxAccounts || settings.maxAccountsPerOrder);
  const want = Math.max(
    0,
    Math.min(accountsWantedFor(result.pending, settings, budget, order.parallelAccounts) - usable, budget - existing.length),
  );
  const fresh = await pickAccountsForOrder(want, existing.map((e) => e.accountId));
  if (fresh.length) {
    await prisma.orderAccount.createMany({ data: fresh.map((a) => ({ orderId, accountId: a.id })), skipDuplicates: true });
  }

  await scheduleOrderRun(orderId, 0, order.priority);
  return { ...result, accountsAdded: fresh.length };
}
