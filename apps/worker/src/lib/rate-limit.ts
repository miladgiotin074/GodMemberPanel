import { prisma } from "@gmp/db";
import { getSettings } from "./settings";

function windowStarts(now = new Date()) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);
  return { dayStart, hourStart };
}

/** Reasons that only last a while — the account may be used again later */
export const TEMPORARY_REASONS = new Set([
  "FLOOD_WAIT",
  "COOLING",
  "HOUR_LIMIT",
  "DAY_LIMIT",
  "LOCKED",
  "BUSY",
  "NETWORK",
  "CONTACT_LIMIT",
]);

export async function canAccountInvite(accountId: string): Promise<{
  ok: boolean;
  reason?: string;
  /** invites still allowed in the current hour/day */
  remaining?: number;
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

  const { dayStart, hourStart } = windowStarts(now);
  const data: Record<string, unknown> = {};
  let invitesToday = account.invitesToday;
  let invitesHour = account.invitesHour;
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
  // A finished flood wait / cooldown means the account is healthy again
  if (account.status === "FLOOD_WAIT" || account.status === "COOLING") {
    data.status = "ACTIVE";
    data.statusReason = null;
    data.floodWaitUntil = null;
    data.coolingUntil = null;
  }
  if (Object.keys(data).length) {
    await prisma.account.update({ where: { id: accountId }, data });
  }

  if (invitesHour >= settings.maxInvitesPerAccountPerHour) return { ok: false, reason: "HOUR_LIMIT" };
  if (invitesToday >= settings.maxInvitesPerAccountPerDay) return { ok: false, reason: "DAY_LIMIT" };

  return {
    ok: true,
    remaining: Math.min(
      settings.maxInvitesPerAccountPerHour - invitesHour,
      settings.maxInvitesPerAccountPerDay - invitesToday,
    ),
  };
}

/** Counters are already rolled over by canAccountInvite() right before each invite. */
export async function bumpInviteCounters(accountId: string, success: boolean) {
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
  const waitMs = Math.ceil(Math.max(seconds, 1) * 1000 * settings.floodCooldownMultiplier);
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
      statusReason: "PEER_FLOOD (spam-limited)",
    },
  });
  return until;
}

/** Rest an account for a fixed time without the flood multiplier (e.g. contact import limit). */
export async function applyRest(accountId: string, seconds: number, reason: string) {
  const until = new Date(Date.now() + seconds * 1000);
  await prisma.account.update({
    where: { id: accountId },
    data: { status: "FLOOD_WAIT", floodWaitUntil: until, statusReason: reason.slice(0, 500) },
  });
  return until;
}
