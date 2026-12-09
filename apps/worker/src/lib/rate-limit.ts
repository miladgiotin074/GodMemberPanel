import { prisma } from "@gmp/db";
import { getSettings } from "./settings";

export async function refreshInviteCounters(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) return null;

  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);

  let invitesToday = account.invitesToday;
  let invitesHour = account.invitesHour;
  const data: Record<string, unknown> = {};

  if (!account.invitesResetDay || account.invitesResetDay < dayStart) {
    invitesToday = 0;
    data.invitesToday = 0;
    data.invitesResetDay = dayStart;
  }
  if (!account.invitesResetHour || account.invitesResetHour < hourStart) {
    invitesHour = 0;
    data.invitesHour = 0;
    data.invitesResetHour = hourStart;
  }

  if (Object.keys(data).length) {
    await prisma.account.update({ where: { id: accountId }, data });
  }

  return { invitesToday, invitesHour };
}

export async function canAccountInvite(accountId: string): Promise<{
  ok: boolean;
  reason?: string;
}> {
  const settings = await getSettings();
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) return { ok: false, reason: "missing" };

  const now = new Date();
  if (account.status === "DISABLED" || account.status === "BANNED" || account.status === "DEAD_SESSION") {
    return { ok: false, reason: account.status };
  }
  if (account.floodWaitUntil && account.floodWaitUntil > now) {
    return { ok: false, reason: "FLOOD_WAIT" };
  }
  if (account.coolingUntil && account.coolingUntil > now) {
    return { ok: false, reason: "COOLING" };
  }

  const counters = await refreshInviteCounters(accountId);
  if (!counters) return { ok: false, reason: "missing" };

  if (counters.invitesHour >= settings.maxInvitesPerAccountPerHour) {
    return { ok: false, reason: "HOUR_LIMIT" };
  }
  if (counters.invitesToday >= settings.maxInvitesPerAccountPerDay) {
    return { ok: false, reason: "DAY_LIMIT" };
  }

  return { ok: true };
}

export async function bumpInviteCounters(accountId: string, success: boolean) {
  await refreshInviteCounters(accountId);
  await prisma.account.update({
    where: { id: accountId },
    data: {
      invitesHour: { increment: 1 },
      invitesToday: { increment: 1 },
      lastUsedAt: new Date(),
      ...(success ? { successCount: { increment: 1 } } : { failCount: { increment: 1 } }),
    },
  });
}

export async function applyFloodWait(accountId: string, seconds: number) {
  const settings = await getSettings();
  const waitMs = Math.ceil(seconds * 1000 * settings.floodCooldownMultiplier);
  const until = new Date(Date.now() + waitMs);
  await prisma.account.update({
    where: { id: accountId },
    data: {
      status: "FLOOD_WAIT",
      floodWaitUntil: until,
      statusReason: `FloodWait ${seconds}s`,
    },
  });
  return until;
}

export async function applyPeerFlood(accountId: string) {
  const settings = await getSettings();
  const until = new Date(Date.now() + settings.peerFloodDisableHours * 3600 * 1000);
  await prisma.account.update({
    where: { id: accountId },
    data: {
      status: "COOLING",
      coolingUntil: until,
      statusReason: "PEER_FLOOD",
    },
  });
  return until;
}
