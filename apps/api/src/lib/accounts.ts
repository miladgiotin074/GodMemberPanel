import { availabilityOf, findAvailableAccounts, getPoolSnapshot, perAccountCapacity, prisma, USABLE_ACCOUNT_STATUSES } from "@gmp/db";
import { accountFailureStatus, isTransientError, LOCK_KEYS, LOCK_TTL, statusAfterHealthyCheck, TG_ERROR_FA, tgError } from "@gmp/shared";
import { redis } from "./redis";
import { getFreezeInfo, phoneOf } from "@gmp/shared/mtproto";
import { withAccountLock, withMtClient } from "./teleproto";
import { getSettings } from "./settings";

/**
 * Connect with the session and refresh the account profile.
 * - 401-family errors → DEAD_SESSION, ban / freeze → BANNED.
 * - Network / proxy problems leave the status untouched (the account is fine,
 *   the connection is not).
 * - A still-running flood wait / cooldown and a manual DISABLED are kept.
 * - Skipped while the account is busy in an order (one connection per session).
 */
export async function healthCheckAccount(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account || account.deletedAt) throw Object.assign(new Error("Not found"), { statusCode: 404, code: "NOT_FOUND" });

  const now = new Date();
  const result = await withAccountLock(accountId, async () => {
    try {
      const { me, freeze } = await withMtClient(account, async (client, me) => ({ me, freeze: await getFreezeInfo(client) }));
      const kept = freeze.frozen
        ? {
            status: "BANNED" as const,
            statusReason: `ACCOUNT_FROZEN: اکانت فریز شده${freeze.until ? ` تا ${freeze.until.toISOString().slice(0, 10)}` : ""}`,
          }
        : statusAfterHealthyCheck(account, now);
      await prisma.account.update({
        where: { id: accountId },
        data: {
          ...kept,
          telegramUserId: me.id != null ? String(me.id) : account.telegramUserId,
          username: me.username ?? account.username,
          phone: phoneOf(me) ?? account.phone,
          lastHealthAt: now,
        },
      });
      if (freeze.frozen) return { ok: false as const, error: "Account is frozen by Telegram", code: "ACCOUNT_FROZEN", status: kept.status };
      return { ok: true as const, status: kept.status };
    } catch (err) {
      const info = tgError(err);
      const failure = accountFailureStatus(info);
      const reason = `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500);
      await prisma.account.update({
        where: { id: accountId },
        data: { ...(failure ? { status: failure } : {}), statusReason: reason, lastHealthAt: now },
      });
      return {
        ok: false as const,
        error: failure ? info.message : isTransientError(info) ? `Connection failed (proxy?): ${info.message}` : info.message,
        code: info.code,
        status: failure ?? account.status,
      };
    }
  });

  if (!result) {
    return { ok: false as const, error: "Account is busy in a running order", code: "BUSY", status: account.status };
  }
  return result;
}

/** Pool usage snapshot, shared with the worker through Redis (~15 s old at most). */
export const poolSnapshot = () => getPoolSnapshot(prisma, redis, LOCK_TTL.poolSnapshotSec);

/** Accounts whose lock is held (busy in an order, a health check or a leave). */
export async function lockedAccounts(ids: string[]) {
  const busy = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const pipe = redis.pipeline();
    for (const id of chunk) pipe.exists(LOCK_KEYS.account(id));
    const res = (await pipe.exec()) ?? [];
    res.forEach(([err, n], j) => {
      if (!err && Number(n) > 0) busy.add(chunk[j]);
    });
  }
  return busy;
}

/** Accounts that can start inviting right now (status, cooldowns, rolling limits, not busy). */
export async function pickAccountsForOrder(limit: number, excludeIds: string[] = []) {
  const settings = await getSettings();
  return findAvailableAccounts(prisma, settings, {
    limit,
    excludeIds,
    needsJoin: true,
    snapshot: await poolSnapshot(),
    isLocked: lockedAccounts,
  });
}

/** Count of accounts that could start inviting right now (no cap). */
export async function countAvailableAccounts() {
  const settings = await getSettings();
  const now = new Date();
  return (await poolSnapshot()).filter((r) => availabilityOf(r, settings, now).state === "ready").length;
}

/** Any account that could ever work again (not dead / banned / disabled / deleted)? */
export async function hasUsableAccounts() {
  return (await prisma.account.count({ where: { status: { in: USABLE_ACCOUNT_STATUSES as never }, deletedAt: null } })) > 0;
}

/**
 * Accounts to put on an order for `pending` targets: as many as can usefully
 * work at once — one account handles up to its limit, more only join in when
 * the workload is bigger. The worker attaches more later when these run out.
 */
export function accountsWantedFor(
  pending: number,
  settings: Awaited<ReturnType<typeof getSettings>>,
  budget: number,
  parallelOverride?: number | null,
) {
  const parallel = Math.max(1, Math.min(parallelOverride ?? settings.parallelAccountsPerOrder, settings.maxConcurrentAccountsGlobal));
  // One turn = at most invitesPerTurn invites, then the account leaves
  const perTurn = Math.max(1, Math.min(perAccountCapacity(settings), settings.invitesPerTurn));
  return Math.max(1, Math.min(parallel, budget, Math.ceil(pending / perTurn)));
}
