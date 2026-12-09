/**
 * Rolling account limits, computed from AccountActivity.
 *
 *  - invites / hour   every invite request sent to Telegram (success or not)
 *  - invites / 24 h   same, over a rolling day
 *  - adds / 24 h      invites that really added the user (the "add cap")
 *  - joins / 24 h     groups joined
 *
 * Rolling windows (not calendar hours/days) are what Telegram itself counts,
 * and they survive deleting orders because activity rows only belong to the
 * account. Shared by the API (account picking, listings) and the worker.
 */
import type { ActivityKind, PrismaClient } from "@prisma/client";

export interface QuotaSettings {
  maxInvitesPerAccountPerHour: number;
  maxInvitesPerAccountPerDay: number;
  maxAddsPerAccount24h: number;
  maxJoinsPerAccount24h: number;
}

export interface AccountUsage {
  invites1h: number;
  invites24h: number;
  adds24h: number;
  joins24h: number;
  contacts24h: number;
}

export type QuotaBlock = "HOUR_LIMIT" | "DAY_LIMIT" | "ADD_LIMIT" | "JOIN_LIMIT";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const EMPTY_USAGE: AccountUsage = { invites1h: 0, invites24h: 0, adds24h: 0, joins24h: 0, contacts24h: 0 };

export async function getUsage(db: PrismaClient, accountIds: string[], now = new Date()) {
  const usage = new Map<string, AccountUsage>();
  for (const id of accountIds) usage.set(id, { ...EMPTY_USAGE });
  const dayAgo = new Date(now.getTime() - DAY);
  const hourAgo = new Date(now.getTime() - HOUR);

  for (let i = 0; i < accountIds.length; i += 1000) {
    const ids = accountIds.slice(i, i + 1000);
    const [day, hour] = await Promise.all([
      db.accountActivity.groupBy({
        by: ["accountId", "kind"],
        where: { accountId: { in: ids }, createdAt: { gt: dayAgo } },
        _count: { _all: true },
      }),
      db.accountActivity.groupBy({
        by: ["accountId"],
        where: { accountId: { in: ids }, kind: "INVITE", createdAt: { gt: hourAgo } },
        _count: { _all: true },
      }),
    ]);
    for (const row of day) {
      const u = usage.get(row.accountId)!;
      const n = row._count._all;
      if (row.kind === "INVITE") u.invites24h = n;
      else if (row.kind === "ADD") u.adds24h = n;
      else if (row.kind === "JOIN") u.joins24h = n;
      else if (row.kind === "CONTACT") u.contacts24h = n;
    }
    for (const row of hour) usage.get(row.accountId)!.invites1h = row._count._all;
  }
  return usage;
}

export async function getAccountUsage(db: PrismaClient, accountId: string, now = new Date()) {
  return (await getUsage(db, [accountId], now)).get(accountId)!;
}

/** Why the account cannot invite right now, or null. needsJoin: it would have to join the group first. */
export function quotaBlock(u: AccountUsage, s: QuotaSettings, opts: { needsJoin?: boolean } = {}): QuotaBlock | null {
  if (u.adds24h >= s.maxAddsPerAccount24h) return "ADD_LIMIT";
  if (u.invites24h >= s.maxInvitesPerAccountPerDay) return "DAY_LIMIT";
  if (u.invites1h >= s.maxInvitesPerAccountPerHour) return "HOUR_LIMIT";
  if (opts.needsJoin && u.joins24h >= s.maxJoinsPerAccount24h) return "JOIN_LIMIT";
  return null;
}

/** Invites the account may still send before any window closes. */
export function remainingInvites(u: AccountUsage, s: QuotaSettings) {
  return Math.max(
    0,
    Math.min(
      s.maxInvitesPerAccountPerHour - u.invites1h,
      s.maxInvitesPerAccountPerDay - u.invites24h,
      s.maxAddsPerAccount24h - u.adds24h,
    ),
  );
}

/** How many targets one account can be expected to handle in one sitting. */
export function perAccountCapacity(s: QuotaSettings) {
  return Math.max(1, Math.min(s.maxInvitesPerAccountPerHour, s.maxInvitesPerAccountPerDay, s.maxAddsPerAccount24h));
}

const BLOCK_WINDOW: Record<QuotaBlock, { kind: ActivityKind; ms: number; cap: keyof QuotaSettings }> = {
  HOUR_LIMIT: { kind: "INVITE", ms: HOUR, cap: "maxInvitesPerAccountPerHour" },
  DAY_LIMIT: { kind: "INVITE", ms: DAY, cap: "maxInvitesPerAccountPerDay" },
  ADD_LIMIT: { kind: "ADD", ms: DAY, cap: "maxAddsPerAccount24h" },
  JOIN_LIMIT: { kind: "JOIN", ms: DAY, cap: "maxJoinsPerAccount24h" },
};

/** The moment the blocking window frees one slot again. */
export async function quotaFreesAt(db: PrismaClient, accountId: string, block: QuotaBlock, s: QuotaSettings, now = new Date()) {
  const w = BLOCK_WINDOW[block];
  const since = new Date(now.getTime() - w.ms);
  const inWindow = await db.accountActivity.count({ where: { accountId, kind: w.kind, createdAt: { gt: since } } });
  const over = inWindow - Number(s[w.cap]);
  const row = await db.accountActivity.findFirst({
    where: { accountId, kind: w.kind, createdAt: { gt: since } },
    orderBy: { createdAt: "asc" },
    skip: Math.max(0, over),
    select: { createdAt: true },
  });
  return new Date((row?.createdAt.getTime() ?? now.getTime()) + w.ms + 1000);
}

export async function recordActivity(db: PrismaClient, accountId: string, kind: ActivityKind, orderId?: string | null) {
  await db.accountActivity.create({ data: { accountId, kind, orderId: orderId ?? null } });
}

/**
 * Healthy accounts that could start inviting right now (status, flood wait,
 * cooldown and every rolling limit), least recently used first.
 */
export async function findAvailableAccounts(
  db: PrismaClient,
  s: QuotaSettings,
  opts: { limit: number; excludeIds?: string[]; needsJoin?: boolean },
) {
  if (opts.limit <= 0) return [];
  const now = new Date();
  const result: Array<{ id: string }> = [];
  const exclude = opts.excludeIds ?? [];
  let cursor: string | undefined;
  for (let page = 0; page < 50 && result.length < opts.limit; page++) {
    const batch = await db.account.findMany({
      where: {
        status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
        ...(exclude.length ? { id: { notIn: exclude } } : {}),
        AND: [
          { OR: [{ floodWaitUntil: null }, { floodWaitUntil: { lte: now } }] },
          { OR: [{ coolingUntil: null }, { coolingUntil: { lte: now } }] },
        ],
      },
      orderBy: [{ lastUsedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
      take: 200,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: { id: true },
    });
    if (!batch.length) break;
    const usage = await getUsage(db, batch.map((a) => a.id), now);
    for (const a of batch) {
      if (!quotaBlock(usage.get(a.id)!, s, { needsJoin: opts.needsJoin ?? true })) result.push(a);
      if (result.length >= opts.limit) break;
    }
    if (batch.length < 200) break;
    cursor = batch[batch.length - 1].id;
  }
  return result;
}

/**
 * Earliest moment some currently blocked account may work again (flood wait,
 * cooldown or a rolling window). An estimate — waking early only costs a check.
 */
export async function nextAvailabilityAt(db: PrismaClient, now = new Date()): Promise<Date | null> {
  const hourAgo = new Date(now.getTime() - HOUR);
  const dayAgo = new Date(now.getTime() - DAY);
  const [flood, cooling, hourInvite, dayAny] = await Promise.all([
    db.account.findFirst({
      where: { status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] }, floodWaitUntil: { gt: now } },
      orderBy: { floodWaitUntil: "asc" },
      select: { floodWaitUntil: true },
    }),
    db.account.findFirst({
      where: { status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] }, coolingUntil: { gt: now } },
      orderBy: { coolingUntil: "asc" },
      select: { coolingUntil: true },
    }),
    db.accountActivity.findFirst({
      where: { kind: "INVITE", createdAt: { gt: hourAgo } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    }),
    db.accountActivity.findFirst({
      where: { kind: { in: ["INVITE", "ADD", "JOIN"] }, createdAt: { gt: dayAgo } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    }),
  ]);
  const candidates = [
    flood?.floodWaitUntil,
    cooling?.coolingUntil,
    hourInvite ? new Date(hourInvite.createdAt.getTime() + HOUR) : null,
    dayAny ? new Date(dayAny.createdAt.getTime() + DAY) : null,
  ].filter((d): d is Date => d instanceof Date && d > now);
  return candidates.length ? new Date(Math.min(...candidates.map((d) => d.getTime())) + 1000) : null;
}

/** Activity older than this is never needed for limits; keep a little for history. */
export async function pruneActivity(db: PrismaClient, keepDays = 7) {
  const res = await db.accountActivity.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - keepDays * DAY) } } });
  return res.count;
}
