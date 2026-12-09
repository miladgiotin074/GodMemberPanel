import { prisma } from "@gmp/db";
import { accountFailureStatus, isTransientError, statusAfterHealthyCheck, TG_ERROR_FA, tgError } from "@gmp/shared";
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
  if (!account) throw Object.assign(new Error("Not found"), { statusCode: 404 });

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

/** Accounts that can be used right now (status + cooldowns + remaining quota). */
export async function pickAccountsForOrder(limit: number, excludeIds: string[] = []) {
  if (limit <= 0) return [];
  const settings = await getSettings();
  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);

  const accounts = await prisma.account.findMany({
    where: {
      status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
      ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}),
      AND: [
        { OR: [{ floodWaitUntil: null }, { floodWaitUntil: { lte: now } }] },
        { OR: [{ coolingUntil: null }, { coolingUntil: { lte: now } }] },
      ],
    },
    orderBy: [{ lastUsedAt: { sort: "asc", nulls: "first" } }, { successCount: "desc" }],
    take: Math.max(limit * 3, 30),
    select: {
      id: true,
      invitesHour: true,
      invitesToday: true,
      invitesResetHour: true,
      invitesResetDay: true,
    },
  });

  return accounts
    .filter((a) => {
      const invitesHour = !a.invitesResetHour || a.invitesResetHour < hourStart ? 0 : a.invitesHour;
      const invitesToday = !a.invitesResetDay || a.invitesResetDay < dayStart ? 0 : a.invitesToday;
      return (
        invitesHour < settings.maxInvitesPerAccountPerHour &&
        invitesToday < settings.maxInvitesPerAccountPerDay
      );
    })
    .slice(0, limit);
}

/** Count of accounts that could start inviting right now. */
export async function countAvailableAccounts() {
  const settings = await getSettings();
  return (await pickAccountsForOrder(Math.max(settings.maxAccountsPerOrder, 1000))).length;
}
