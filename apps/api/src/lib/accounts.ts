import { prisma, AccountStatus } from "@gmp/db";
import { withMtClient } from "./teleproto";
import { getSettings } from "./settings";

export async function healthCheckAccount(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) throw new Error("Account not found");

  try {
    const me = await withMtClient(account.sessionString, async (client) => client.getMe());
    const anyMe = me as { id?: unknown; username?: string; phone?: string };
    await prisma.account.update({
      where: { id: accountId },
      data: {
        status: "ACTIVE",
        statusReason: null,
        telegramUserId: anyMe.id != null ? String(anyMe.id) : account.telegramUserId,
        username: anyMe.username ?? account.username,
        phone: anyMe.phone ?? account.phone,
        lastHealthAt: new Date(),
      },
    });
    return { ok: true as const, me: anyMe };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status: AccountStatus =
      message.includes("SESSION_DEAD") || message.includes("AUTH_KEY")
        ? "DEAD_SESSION"
        : message.toUpperCase().includes("BAN") || message.toUpperCase().includes("FROZEN")
          ? "BANNED"
          : "DISABLED";

    await prisma.account.update({
      where: { id: accountId },
      data: {
        status,
        statusReason: message.slice(0, 500),
        lastHealthAt: new Date(),
      },
    });
    return { ok: false as const, error: message, status };
  }
}

/**
 * Pick least-recently-used healthy accounts with remaining hourly/daily quota.
 * Soft-shares across orders; hard exclusion of dead/banned/disabled.
 */
export async function pickAccountsForOrder(limit: number) {
  const settings = await getSettings();
  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);

  const accounts = await prisma.account.findMany({
    where: {
      status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
      AND: [
        { OR: [{ floodWaitUntil: null }, { floodWaitUntil: { lte: now } }] },
        { OR: [{ coolingUntil: null }, { coolingUntil: { lte: now } }] },
      ],
    },
    orderBy: [{ lastUsedAt: "asc" }, { invitesHour: "asc" }, { successCount: "desc" }],
    take: Math.max(limit * 3, 30),
  });

  const eligible = accounts.filter((a) => {
    const invitesHour =
      !a.invitesResetHour || a.invitesResetHour < hourStart ? 0 : a.invitesHour;
    const invitesToday =
      !a.invitesResetDay || a.invitesResetDay < dayStart ? 0 : a.invitesToday;
    if (invitesHour >= settings.maxInvitesPerAccountPerHour) return false;
    if (invitesToday >= settings.maxInvitesPerAccountPerDay) return false;
    return true;
  });

  return eligible.slice(0, limit);
}
