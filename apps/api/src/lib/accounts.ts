import { prisma, type AccountStatus } from "@gmp/db";
import { accountFailureStatus, isTransientError, tgError } from "@gmp/shared";
import { withMtClient } from "./teleproto";
import { getSettings } from "./settings";

/**
 * Connect with the session and refresh the account profile.
 * - Dead / banned sessions are marked as such.
 * - Network / proxy problems leave the status untouched (the account is fine,
 *   the connection is not) — previously they disabled every account.
 * - A still-running flood wait / cooldown and a manual DISABLED are kept.
 */
export async function healthCheckAccount(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) throw Object.assign(new Error("Not found"), { statusCode: 404 });

  const now = new Date();
  try {
    const me = await withMtClient(account.sessionString, async (client) => client.getMe());
    const anyMe = me as { id?: unknown; username?: string; phone?: string };

    let status: AccountStatus = "ACTIVE";
    let statusReason: string | null = null;
    if (account.status === "DISABLED") {
      status = "DISABLED";
      statusReason = account.statusReason;
    } else if (account.floodWaitUntil && account.floodWaitUntil > now) {
      status = "FLOOD_WAIT";
      statusReason = account.statusReason;
    } else if (account.coolingUntil && account.coolingUntil > now) {
      status = "COOLING";
      statusReason = account.statusReason;
    }

    await prisma.account.update({
      where: { id: accountId },
      data: {
        status,
        statusReason,
        telegramUserId: anyMe.id != null ? String(anyMe.id) : account.telegramUserId,
        username: anyMe.username ?? account.username,
        phone: anyMe.phone ? (anyMe.phone.startsWith("+") ? anyMe.phone : `+${anyMe.phone}`) : account.phone,
        lastHealthAt: now,
      },
    });
    return { ok: true as const, status };
  } catch (err) {
    const info = tgError(err);
    const failure = accountFailureStatus(info);
    if (failure) {
      await prisma.account.update({
        where: { id: accountId },
        data: { status: failure, statusReason: `${info.code}: ${info.message}`.slice(0, 500), lastHealthAt: now },
      });
      return { ok: false as const, error: info.message, code: info.code, status: failure };
    }

    await prisma.account.update({
      where: { id: accountId },
      data: { statusReason: `${info.code}: ${info.message}`.slice(0, 500), lastHealthAt: now },
    });
    return {
      ok: false as const,
      error: isTransientError(info) ? `Connection failed (proxy?): ${info.message}` : info.message,
      code: info.code,
      status: account.status,
    };
  }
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
