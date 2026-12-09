import { prisma } from "@gmp/db";
import { getSettings } from "./settings";

/** Attach extra healthy accounts (with quota left) to an order that still has pending targets */
export async function attachMoreAccounts(orderId: string, want: number) {
  if (want <= 0) return 0;
  const settings = await getSettings();
  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);

  const existing = await prisma.orderAccount.findMany({
    where: { orderId },
    select: { accountId: true },
  });

  const candidates = await prisma.account.findMany({
    where: {
      status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
      id: { notIn: existing.map((e) => e.accountId) },
      AND: [
        { OR: [{ floodWaitUntil: null }, { floodWaitUntil: { lte: now } }] },
        { OR: [{ coolingUntil: null }, { coolingUntil: { lte: now } }] },
      ],
    },
    orderBy: [{ lastUsedAt: { sort: "asc", nulls: "first" } }, { successCount: "desc" }],
    take: Math.min(want, settings.maxAccountsPerOrder) * 3,
  });

  const usable = candidates
    .filter((a) => {
      const hour = !a.invitesResetHour || a.invitesResetHour < hourStart ? 0 : a.invitesHour;
      const day = !a.invitesResetDay || a.invitesResetDay < dayStart ? 0 : a.invitesToday;
      return hour < settings.maxInvitesPerAccountPerHour && day < settings.maxInvitesPerAccountPerDay;
    })
    .slice(0, Math.min(want, settings.maxAccountsPerOrder));

  if (!usable.length) return 0;

  const res = await prisma.orderAccount.createMany({
    data: usable.map((a) => ({ orderId, accountId: a.id })),
    skipDuplicates: true,
  });

  return res.count;
}

/** Earliest moment a currently unavailable account frees up (flood wait / cooldown / next hour) */
export async function nextAccountAvailableAt(): Promise<Date | null> {
  const now = new Date();
  const soonest = await prisma.account.findFirst({
    where: {
      status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
      OR: [{ floodWaitUntil: { gt: now } }, { coolingUntil: { gt: now } }],
    },
    orderBy: [{ floodWaitUntil: { sort: "asc", nulls: "last" } }],
    select: { floodWaitUntil: true, coolingUntil: true },
  });
  const nextHour = new Date(now);
  nextHour.setMinutes(60, 5, 0);
  const candidates = [soonest?.floodWaitUntil, soonest?.coolingUntil, nextHour].filter(
    (d): d is Date => d instanceof Date && d > now,
  );
  return candidates.length ? new Date(Math.min(...candidates.map((d) => d.getTime()))) : null;
}
