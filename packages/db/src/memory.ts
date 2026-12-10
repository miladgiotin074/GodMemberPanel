/**
 * Target memory: results of earlier orders that let later orders skip work.
 * Memory only ever *skips* a target, it never causes an invite.
 *
 *  - GroupMemory   users added to / found in a group (per Telegram group identity)
 *  - TargetMemory  users that were privacy-restricted or invalid (time-limited)
 *  - Blacklist     users never to invite
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { NOW_UTC, targetKeySql } from "./sql";

type Db = PrismaClient | Prisma.TransactionClient;

export type MemorySkipCode = "BLACKLISTED" | "KNOWN_MEMBER" | "KNOWN_PRIVACY" | "KNOWN_INVALID";

export interface MemoryOptions {
  /** Telegram group identity (channel:<id> / chat:<id>), null when not known yet */
  groupRef: string | null;
  skipMembers: boolean;
  privacyDays: number;
  invalidDays: number;
}

/** Codes that mean the user can never be added by anyone (not group-specific). */
export const GLOBAL_INVALID_CODES = new Set([
  "USERNAME_NOT_OCCUPIED",
  "USERNAME_INVALID",
  "USERNAME_NOT_FOUND",
  "USER_DELETED",
  "INPUT_USER_DEACTIVATED",
  "USER_BOT",
  "BOT_GROUPS_BLOCKED",
  "NOT_A_USER",
  "PHONE_NOT_ON_TELEGRAM",
  "PHONE_NUMBER_INVALID",
  "USER_ID_INVALID",
]);

export const PRIVACY_CODES = new Set(["USER_PRIVACY_RESTRICTED", "USER_NOT_MUTUAL_CONTACT", "PREMIUM_REQUIRED"]);

/**
 * Mark PENDING targets of an order that memory says to skip. One statement:
 * classify, mark SKIPPED with lastCode, bump skippedCount. markApplied stamps
 * memoryAppliedAt (only once the group identity was known).
 */
export async function applyMemory(db: Db, orderId: string, opts: MemoryOptions & { markApplied: boolean }) {
  const key = targetKeySql("t");
  const rows = await db.$queryRaw<Array<{ code: MemorySkipCode; n: number }>>`
    WITH m AS (
      SELECT t."id",
        CASE
          WHEN b."key" IS NOT NULL THEN 'BLACKLISTED'
          WHEN ${opts.skipMembers}::boolean AND gm."key" IS NOT NULL THEN 'KNOWN_MEMBER'
          WHEN ${opts.privacyDays}::int > 0 AND tm."result" = 'PRIVACY'
               AND tm."updatedAt" > ${NOW_UTC} - (${opts.privacyDays}::int * interval '1 day') THEN 'KNOWN_PRIVACY'
          WHEN ${opts.invalidDays}::int > 0 AND tm."result" = 'INVALID'
               AND tm."updatedAt" > ${NOW_UTC} - (${opts.invalidDays}::int * interval '1 day') THEN 'KNOWN_INVALID'
        END AS code
      FROM "OrderTarget" t
      LEFT JOIN "Blacklist" b ON b."key" = ${key}
      LEFT JOIN "GroupMemory" gm ON gm."groupRef" = ${opts.groupRef}::text AND gm."key" = ${key}
      LEFT JOIN "TargetMemory" tm ON tm."key" = ${key}
      WHERE t."orderId" = ${orderId} AND t."status" = 'PENDING'
    ),
    u AS (
      UPDATE "OrderTarget" t
      SET "status" = 'SKIPPED', "lastCode" = m.code, "doneAt" = ${NOW_UTC}
      FROM m
      WHERE t."id" = m."id" AND m.code IS NOT NULL AND t."status" = 'PENDING'
      RETURNING m.code AS code
    ),
    o AS (
      UPDATE "Order"
      SET "skippedCount" = "skippedCount" + (SELECT count(*) FROM u)::int,
          "memoryAppliedAt" = CASE WHEN ${opts.markApplied}::boolean THEN ${NOW_UTC} ELSE "memoryAppliedAt" END,
          "updatedAt" = ${NOW_UTC}
      WHERE "id" = ${orderId}
      RETURNING 1
    )
    SELECT code, count(*)::int AS n FROM u GROUP BY code`;
  const out: Record<MemorySkipCode, number> = { BLACKLISTED: 0, KNOWN_MEMBER: 0, KNOWN_PRIVACY: 0, KNOWN_INVALID: 0 };
  for (const r of rows) out[r.code] = r.n;
  return out;
}

/** How many of these keys memory would skip (new-order preview). */
export async function previewMemory(db: Db, keys: string[], opts: MemoryOptions) {
  const empty = { blacklisted: 0, members: 0, privacy: 0, invalid: 0 };
  if (!keys.length) return empty;
  const rows = await db.$queryRaw<Array<typeof empty>>`
    SELECT
      count(*) FILTER (WHERE b."key" IS NOT NULL)::int AS blacklisted,
      count(*) FILTER (WHERE b."key" IS NULL AND ${opts.skipMembers}::boolean AND gm."key" IS NOT NULL)::int AS members,
      count(*) FILTER (WHERE b."key" IS NULL AND NOT (${opts.skipMembers}::boolean AND gm."key" IS NOT NULL)
        AND ${opts.privacyDays}::int > 0 AND tm."result" = 'PRIVACY'
        AND tm."updatedAt" > ${NOW_UTC} - (${opts.privacyDays}::int * interval '1 day'))::int AS privacy,
      count(*) FILTER (WHERE b."key" IS NULL AND NOT (${opts.skipMembers}::boolean AND gm."key" IS NOT NULL)
        AND ${opts.invalidDays}::int > 0 AND tm."result" = 'INVALID'
        AND tm."updatedAt" > ${NOW_UTC} - (${opts.invalidDays}::int * interval '1 day'))::int AS invalid
    FROM unnest(${keys}::text[]) AS k("key")
    LEFT JOIN "Blacklist" b ON b."key" = k."key"
    LEFT JOIN "GroupMemory" gm ON gm."groupRef" = ${opts.groupRef}::text AND gm."key" = k."key"
    LEFT JOIN "TargetMemory" tm ON tm."key" = k."key"`;
  return rows[0] ?? empty;
}

export interface MemoryWrite {
  groupRef: string | null;
  key: string;
  status: string;
  code: string | null;
  tgUserId: string | null;
  orderId: string;
}

/** Remember a final result (inside the finalize transaction). */
export async function writeMemory(db: Db, w: MemoryWrite) {
  if ((w.status === "SUCCESS" || w.status === "ALREADY_MEMBER") && w.groupRef) {
    const result = w.status === "SUCCESS" ? "ADDED" : "MEMBER";
    await db.$executeRaw`
      INSERT INTO "GroupMemory" ("groupRef", "key", "tgUserId", "result", "orderId", "updatedAt")
      VALUES (${w.groupRef}, ${w.key}, ${w.tgUserId}::text, ${result}, ${w.orderId}, ${NOW_UTC})
      ON CONFLICT ("groupRef", "key") DO UPDATE
      SET "result" = EXCLUDED."result",
          "tgUserId" = COALESCE(EXCLUDED."tgUserId", "GroupMemory"."tgUserId"),
          "orderId" = EXCLUDED."orderId",
          "updatedAt" = EXCLUDED."updatedAt"`;
    // Someone could add the user: an old privacy / invalid note is wrong now
    await db.$executeRaw`DELETE FROM "TargetMemory" WHERE "key" = ${w.key}`;
    return;
  }
  const result =
    w.status === "PRIVACY" || (w.code && PRIVACY_CODES.has(w.code))
      ? "PRIVACY"
      : w.status === "INVALID" && w.code && GLOBAL_INVALID_CODES.has(w.code)
        ? "INVALID"
        : null;
  if (!result) return;
  await db.$executeRaw`
    INSERT INTO "TargetMemory" ("key", "tgUserId", "result", "code", "hits", "updatedAt")
    VALUES (${w.key}, ${w.tgUserId}::text, ${result}, ${w.code}::text, 1, ${NOW_UTC})
    ON CONFLICT ("key") DO UPDATE
    SET "result" = EXCLUDED."result",
        "code" = EXCLUDED."code",
        "tgUserId" = COALESCE(EXCLUDED."tgUserId", "TargetMemory"."tgUserId"),
        "hits" = "TargetMemory"."hits" + 1,
        "updatedAt" = EXCLUDED."updatedAt"`;
}

/** The Telegram group identity already learned by an earlier order on the same link. */
export async function knownGroupRef(db: Db, groupKey: string | null) {
  if (!groupKey) return null;
  const row = await db.order.findFirst({
    where: { groupKey, groupRef: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { groupRef: true },
  });
  return row?.groupRef ?? null;
}

export async function memoryStats(db: Db) {
  const [groups, targets, blacklist] = await Promise.all([
    db.$queryRaw<Array<{ groupRef: string; n: number; last: Date }>>`
      SELECT "groupRef", count(*)::int AS n, max("updatedAt") AS last
      FROM "GroupMemory" GROUP BY "groupRef" ORDER BY max("updatedAt") DESC LIMIT 200`,
    db.$queryRaw<Array<{ result: string; n: number }>>`
      SELECT "result", count(*)::int AS n FROM "TargetMemory" GROUP BY "result"`,
    db.blacklist.count(),
  ]);
  return { groups, targets: Object.fromEntries(targets.map((t) => [t.result, t.n])) as Record<string, number>, blacklist };
}

/** Drop memory older than the retention windows (housekeeping). */
export async function pruneMemory(db: Db, opts: { privacyDays: number; invalidDays: number }) {
  const keep = Math.max(opts.privacyDays, opts.invalidDays, 1);
  return db.$executeRaw`DELETE FROM "TargetMemory" WHERE "updatedAt" < ${NOW_UTC} - (${keep}::int * interval '1 day')`;
}
