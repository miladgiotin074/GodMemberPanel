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
import { NOW_UTC } from "./sql";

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

// ─── Pool snapshot (dashboards, listings, account picking) ───────────────────

/** One account with its rolling usage — one SQL aggregate for the whole pool. */
export interface PoolRow {
  id: string;
  status: string;
  floodWaitUntil: Date | null;
  coolingUntil: Date | null;
  contactsBlockedUntil: Date | null;
  lastUsedAt: Date | null;
  lastHealthAt: Date | null;
  inv1h: number;
  inv24h: number;
  adds24h: number;
  joins24h: number;
  contacts24h: number;
  oldestInv1h: Date | null;
  oldestInv24h: Date | null;
  oldestAdd24h: Date | null;
  oldestJoin24h: Date | null;
}

export const USABLE_ACCOUNT_STATUSES = ["ACTIVE", "COOLING", "FLOOD_WAIT"];

export async function poolSnapshotRows(db: PrismaClient): Promise<PoolRow[]> {
  return db.$queryRaw<PoolRow[]>`
    SELECT a."id", a."status"::text AS "status", a."floodWaitUntil", a."coolingUntil", a."contactsBlockedUntil",
           a."lastUsedAt", a."lastHealthAt",
           COALESCE(u.i1, 0)::int AS "inv1h", COALESCE(u.i24, 0)::int AS "inv24h", COALESCE(u.ad, 0)::int AS "adds24h",
           COALESCE(u.j, 0)::int AS "joins24h", COALESCE(u.c, 0)::int AS "contacts24h",
           u.oi1 AS "oldestInv1h", u.oi24 AS "oldestInv24h", u.oad AS "oldestAdd24h", u.oj AS "oldestJoin24h"
    FROM "Account" a
    LEFT JOIN (
      SELECT "accountId",
        count(*) FILTER (WHERE "kind" = 'INVITE' AND "createdAt" > ${NOW_UTC} - interval '1 hour') AS i1,
        count(*) FILTER (WHERE "kind" = 'INVITE') AS i24,
        count(*) FILTER (WHERE "kind" = 'ADD') AS ad,
        count(*) FILTER (WHERE "kind" = 'JOIN') AS j,
        count(*) FILTER (WHERE "kind" = 'CONTACT') AS c,
        min("createdAt") FILTER (WHERE "kind" = 'INVITE' AND "createdAt" > ${NOW_UTC} - interval '1 hour') AS oi1,
        min("createdAt") FILTER (WHERE "kind" = 'INVITE') AS oi24,
        min("createdAt") FILTER (WHERE "kind" = 'ADD') AS oad,
        min("createdAt") FILTER (WHERE "kind" = 'JOIN') AS oj
      FROM "AccountActivity"
      WHERE "createdAt" > ${NOW_UTC} - interval '24 hours'
      GROUP BY "accountId"
    ) u ON u."accountId" = a."id"
    WHERE a."deletedAt" IS NULL`;
}

/** Minimal cache interface (ioredis fits). */
export interface SnapshotCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
}

const SNAPSHOT_KEY = "gmp:cache:pool-snapshot";
const DATE_FIELDS = [
  "floodWaitUntil",
  "coolingUntil",
  "contactsBlockedUntil",
  "lastUsedAt",
  "lastHealthAt",
  "oldestInv1h",
  "oldestInv24h",
  "oldestAdd24h",
  "oldestJoin24h",
] as const;

/** Pool snapshot cached ~15 s across processes. Exact per-account checks stay in the worker. */
export async function getPoolSnapshot(db: PrismaClient, cache?: SnapshotCache | null, ttlSec = 15): Promise<PoolRow[]> {
  if (cache) {
    try {
      const hit = await cache.get(SNAPSHOT_KEY);
      if (hit) {
        const rows = JSON.parse(hit) as PoolRow[];
        for (const r of rows) for (const f of DATE_FIELDS) r[f] = r[f] ? new Date(r[f] as unknown as string) : null;
        return rows;
      }
    } catch {
      /* fall through to the database */
    }
  }
  const rows = await poolSnapshotRows(db);
  if (cache) await cache.set(SNAPSHOT_KEY, JSON.stringify(rows), "EX", ttlSec).catch(() => undefined);
  return rows;
}

export function usageOf(r: PoolRow): AccountUsage {
  return { invites1h: r.inv1h, invites24h: r.inv24h, adds24h: r.adds24h, joins24h: r.joins24h, contacts24h: r.contacts24h };
}

export type Availability =
  | { state: "ready"; remaining: number }
  | { state: "limit"; block: QuotaBlock; freesAt: Date | null }
  | { state: "resting"; reason: "FLOOD_WAIT" | "COOLING"; freesAt: Date }
  | { state: "dead"; reason: string }
  | { state: "disabled" };

/** Where an account stands right now, from a snapshot row. */
export function availabilityOf(r: PoolRow, s: QuotaSettings, now = new Date(), opts: { needsJoin?: boolean } = {}): Availability {
  if (r.status === "DISABLED") return { state: "disabled" };
  if (!USABLE_ACCOUNT_STATUSES.includes(r.status)) return { state: "dead", reason: r.status };
  if (r.floodWaitUntil && r.floodWaitUntil > now) return { state: "resting", reason: "FLOOD_WAIT", freesAt: r.floodWaitUntil };
  if (r.coolingUntil && r.coolingUntil > now) return { state: "resting", reason: "COOLING", freesAt: r.coolingUntil };
  const u = usageOf(r);
  const block = quotaBlock(u, s, { needsJoin: opts.needsJoin ?? true });
  if (block) {
    const oldest =
      block === "HOUR_LIMIT" ? r.oldestInv1h : block === "DAY_LIMIT" ? r.oldestInv24h : block === "ADD_LIMIT" ? r.oldestAdd24h : r.oldestJoin24h;
    const windowMs = block === "HOUR_LIMIT" ? HOUR : DAY;
    return { state: "limit", block, freesAt: oldest ? new Date(oldest.getTime() + windowMs + 1000) : null };
  }
  return { state: "ready", remaining: remainingInvites(u, s) };
}

/**
 * Healthy accounts that could start inviting right now (status, flood wait,
 * cooldown and every rolling limit), least recently used first. isLocked
 * filters accounts busy in another order (Redis lock held).
 */
export async function findAvailableAccounts(
  db: PrismaClient,
  s: QuotaSettings,
  opts: {
    limit: number;
    excludeIds?: string[];
    needsJoin?: boolean;
    snapshot?: PoolRow[];
    isLocked?: (ids: string[]) => Promise<Set<string>>;
  },
) {
  if (opts.limit <= 0) return [];
  const now = new Date();
  const exclude = new Set(opts.excludeIds ?? []);
  const rows = opts.snapshot ?? (await poolSnapshotRows(db));
  const ready = rows
    .filter((r) => !exclude.has(r.id) && availabilityOf(r, s, now, { needsJoin: opts.needsJoin ?? true }).state === "ready")
    .sort((a, b) => (a.lastUsedAt?.getTime() ?? 0) - (b.lastUsedAt?.getTime() ?? 0) || (a.id < b.id ? -1 : 1));
  const candidates = ready.slice(0, Math.max(opts.limit * 3, opts.limit + 10));
  const locked = opts.isLocked && candidates.length ? await opts.isLocked(candidates.map((r) => r.id)) : new Set<string>();
  return candidates.filter((r) => !locked.has(r.id)).slice(0, opts.limit).map((r) => ({ id: r.id }));
}

/**
 * Earliest moment one of these accounts (or the whole pool) may work again:
 * flood wait, cooldown or a rolling window. An estimate — waking early only costs a check.
 */
export function nextAvailabilityFrom(rows: PoolRow[], s: QuotaSettings, now = new Date()): Date | null {
  let best: number | null = null;
  for (const r of rows) {
    const a = availabilityOf(r, s, now, { needsJoin: false });
    const at = a.state === "resting" ? a.freesAt : a.state === "limit" ? a.freesAt : null;
    if (at && at > now && (best == null || at.getTime() < best)) best = at.getTime();
  }
  return best == null ? null : new Date(best + 1000);
}

export async function nextAvailabilityAt(db: PrismaClient, s: QuotaSettings, accountIds?: string[], now = new Date()) {
  let rows = await poolSnapshotRows(db);
  if (accountIds) {
    const ids = new Set(accountIds);
    rows = rows.filter((r) => ids.has(r.id));
  }
  return nextAvailabilityFrom(rows, s, now);
}

/** Activity older than this is never needed for limits; keep a little for history. */
export async function pruneActivity(db: PrismaClient, keepDays = 7) {
  const res = await db.accountActivity.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - keepDays * DAY) } } });
  return res.count;
}
