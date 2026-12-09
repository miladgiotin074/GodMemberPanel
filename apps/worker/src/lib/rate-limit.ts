import { getAccountUsage, prisma, quotaBlock, quotaFreesAt, recordActivity, remainingInvites, type QuotaBlock } from "@gmp/db";
import { getSettings } from "./settings";

/** Reasons that only last a while — the account may be used again later in the same order */
export const TEMPORARY_REASONS = new Set([
  "FLOOD_WAIT",
  "COOLING",
  "HOUR_LIMIT",
  "DAY_LIMIT",
  "ADD_LIMIT",
  "JOIN_LIMIT",
  "LOCKED",
  "BUSY",
  "NETWORK",
  "CONTACT_LIMIT",
]);

export const QUOTA_FA: Record<QuotaBlock, string> = {
  HOUR_LIMIT: "سقف دعوت ساعتی",
  DAY_LIMIT: "سقف دعوت ۲۴ ساعته",
  ADD_LIMIT: "سقف ادد موفق ۲۴ ساعته",
  JOIN_LIMIT: "سقف عضویت در گروه (۲۴ ساعت)",
};

export type InviteCheck =
  | { ok: true; remaining: number }
  | { ok: false; reason: string; quota?: QuotaBlock; until?: Date };

/**
 * Can this account send an invite right now? Clears an expired flood wait /
 * cooldown. needsJoin: the account is not in the group yet, so the join cap
 * applies as well.
 */
export async function canAccountInvite(accountId: string, opts: { needsJoin?: boolean } = {}): Promise<InviteCheck> {
  const settings = await getSettings();
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { status: true, floodWaitUntil: true, coolingUntil: true },
  });
  if (!account) return { ok: false, reason: "missing" };

  const now = new Date();
  if (account.status === "DISABLED" || account.status === "BANNED" || account.status === "DEAD_SESSION") {
    return { ok: false, reason: account.status };
  }
  if (account.floodWaitUntil && account.floodWaitUntil > now) {
    return { ok: false, reason: "FLOOD_WAIT", until: account.floodWaitUntil };
  }
  if (account.coolingUntil && account.coolingUntil > now) {
    return { ok: false, reason: "COOLING", until: account.coolingUntil };
  }
  // A finished flood wait / cooldown means the account is healthy again
  if (account.status === "FLOOD_WAIT" || account.status === "COOLING") {
    await prisma.account.update({
      where: { id: accountId },
      data: { status: "ACTIVE", statusReason: null, floodWaitUntil: null, coolingUntil: null },
    });
  }

  const usage = await getAccountUsage(prisma, accountId, now);
  const block = quotaBlock(usage, settings, { needsJoin: opts.needsJoin });
  if (block) {
    return { ok: false, reason: block, quota: block, until: await quotaFreesAt(prisma, accountId, block, settings, now) };
  }
  return { ok: true, remaining: remainingInvites(usage, settings) };
}

/** An invite request reached Telegram; added = the user really joined the group. */
export async function recordInviteSent(accountId: string, orderId: string, added: boolean) {
  await prisma.$transaction([
    prisma.accountActivity.create({ data: { accountId, orderId, kind: "INVITE" } }),
    ...(added ? [prisma.accountActivity.create({ data: { accountId, orderId, kind: "ADD" } })] : []),
    prisma.account.update({
      where: { id: accountId },
      data: {
        lastUsedAt: new Date(),
        ...(added ? { successCount: { increment: 1 } } : { failCount: { increment: 1 } }),
      },
    }),
  ]);
}

export async function recordJoin(accountId: string, orderId: string) {
  await recordActivity(prisma, accountId, "JOIN", orderId);
}

export async function recordContactImport(accountId: string, orderId: string) {
  await recordActivity(prisma, accountId, "CONTACT", orderId);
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
