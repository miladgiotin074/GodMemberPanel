/**
 * Order state and target leases, shared by the worker and the API.
 *
 *  - Every status change is conditional (transitionOrder): a write that would
 *    overwrite an admin's pause / cancel changes nothing and returns false.
 *  - A target is claimed by one account turn (claimedBy = turn token). Only the
 *    holder can finalize or release it, and counters move in the same statement
 *    as the target, so a lost lease or a second finalize never counts twice.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { NOW_UTC } from "./sql";
import { writeMemory, type MemoryWrite } from "./memory";

type Db = PrismaClient | Prisma.TransactionClient;

export type ClaimedTarget = {
  id: string;
  value: string;
  kind: "USERNAME" | "PHONE";
  attempts: number;
  transientCount: number;
};

export type FinalStatus = "SUCCESS" | "ALREADY_MEMBER" | "PRIVACY" | "INVALID" | "FLOOD" | "SKIPPED" | "FAILED";

export interface OrderCounters {
  status: string;
  successCount: number;
  memberCount: number;
  failedCount: number;
  skippedCount: number;
  totalTargets: number;
  waitCode: string | null;
  waitUntil: Date | null;
}

/** Conditional status change. false = the order is gone or no longer in one of `from`. */
export async function transitionOrder(
  db: Db,
  orderId: string,
  from: readonly string[],
  data: Prisma.OrderUpdateManyMutationInput,
) {
  const res = await db.order.updateMany({
    where: { id: orderId, status: { in: from as Prisma.EnumOrderStatusFilter["in"] } },
    data,
  });
  return res.count === 1;
}

/**
 * Claim the next PENDING target for one account turn. phones=false: the account
 * may not import contacts right now, so it only takes usernames.
 */
export async function claimTarget(
  db: Db,
  orderId: string,
  token: string,
  opts: { phones: boolean },
): Promise<ClaimedTarget | null> {
  const rows = await db.$queryRaw<ClaimedTarget[]>`
    UPDATE "OrderTarget" t
    SET "status" = 'CLAIMED', "claimedBy" = ${token}, "claimedAt" = ${NOW_UTC}
    WHERE t."id" = (
      SELECT "id" FROM "OrderTarget"
      WHERE "orderId" = ${orderId} AND "status" = 'PENDING'
        AND (${opts.phones}::boolean OR "kind" = 'USERNAME')
      ORDER BY "attempts" ASC, "createdAt" ASC, "id" ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING t."id", t."value", t."kind"::text AS "kind", t."attempts", t."transientCount"`;
  return rows[0] ?? null;
}

function counterDelta(status: FinalStatus) {
  return {
    s: status === "SUCCESS" ? 1 : 0,
    m: status === "ALREADY_MEMBER" ? 1 : 0,
    sk: status === "SKIPPED" ? 1 : 0,
    f: ["PRIVACY", "INVALID", "FLOOD", "FAILED"].includes(status) ? 1 : 0,
  };
}

export interface FinalizeInput {
  orderId: string;
  targetId: string;
  token: string;
  accountId: string | null;
  status: FinalStatus;
  code?: string | null;
  message?: string | null;
  tgUserId?: string | null;
  /** Memory write-back (group identity + target key), or null */
  memory?: Omit<MemoryWrite, "status" | "code" | "tgUserId" | "orderId"> | null;
}

/**
 * Record a final result. Returns the order counters, or null when this turn no
 * longer holds the target (lease lost, order deleted) — nothing is counted then.
 */
export async function finalizeTarget(db: PrismaClient, input: FinalizeInput): Promise<OrderCounters | null> {
  const d = counterDelta(input.status);
  const message = input.message ? input.message.slice(0, 500) : null;
  const code = input.code ?? null;
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<OrderCounters[]>`
      WITH t AS (
        UPDATE "OrderTarget"
        SET "status" = CAST(${input.status} AS "InviteResultStatus"),
            "lastCode" = ${code}::text,
            "lastMessage" = ${message}::text,
            "lastAccountId" = ${input.accountId}::text,
            "tgUserId" = COALESCE(${input.tgUserId ?? null}::text, "tgUserId"),
            "doneAt" = ${NOW_UTC},
            "claimedBy" = NULL,
            "claimedAt" = NULL
        WHERE "id" = ${input.targetId} AND "status" = 'CLAIMED' AND "claimedBy" = ${input.token}
        RETURNING "id"
      )
      UPDATE "Order"
      SET "successCount" = "successCount" + ${d.s}::int,
          "memberCount" = "memberCount" + ${d.m}::int,
          "failedCount" = "failedCount" + ${d.f}::int,
          "skippedCount" = "skippedCount" + ${d.sk}::int,
          "lastProgressAt" = ${NOW_UTC},
          "updatedAt" = ${NOW_UTC}
      WHERE "id" = ${input.orderId} AND EXISTS (SELECT 1 FROM t)
      RETURNING "status"::text AS "status", "successCount", "memberCount", "failedCount", "skippedCount",
                "totalTargets", "waitCode", "waitUntil"`;
    const row = rows[0];
    if (!row) return null;
    await tx.inviteResult.create({
      data: {
        orderId: input.orderId,
        targetId: input.targetId,
        accountId: input.accountId,
        status: input.status,
        errorCode: code,
        errorMessage: message,
      },
    });
    if (input.memory) {
      await writeMemory(tx, {
        ...input.memory,
        status: input.status,
        code,
        tgUserId: input.tgUserId ?? null,
        orderId: input.orderId,
      });
    }
    return row;
  });
}

export interface ReleaseInput {
  orderId: string;
  targetId: string;
  token: string;
  accountId?: string | null;
  /** an unknown failure: uses one attempt */
  burn?: boolean;
  /** a connection error: counts toward transientCount (every `perAttempt` = one attempt) */
  transient?: boolean;
  maxAttempts: number;
  perAttempt: number;
  code?: string | null;
  message?: string | null;
}

/**
 * Give a claimed target back. With burn/transient the try is counted; once the
 * target used up its attempts it is recorded as FAILED (MAX_ATTEMPTS).
 */
export async function releaseTarget(db: PrismaClient, input: ReleaseInput): Promise<"requeued" | "failed" | "lost"> {
  const burn = input.burn ? 1 : 0;
  const tr = input.transient ? 1 : 0;
  const code = input.code ?? null;
  const message = input.message ? input.message.slice(0, 500) : null;
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ attempts: number }>>`
      UPDATE "OrderTarget"
      SET "transientCount" = "transientCount" + ${tr}::int,
          "attempts" = "attempts" + ${burn}::int
            + (CASE WHEN ${tr}::int = 1 AND ("transientCount" + 1) % ${input.perAttempt}::int = 0 THEN 1 ELSE 0 END),
          "status" = 'PENDING',
          "claimedBy" = NULL,
          "claimedAt" = NULL,
          "lastCode" = COALESCE(${code}::text, "lastCode"),
          "lastMessage" = COALESCE(${message}::text, "lastMessage"),
          "lastAccountId" = COALESCE(${input.accountId ?? null}::text, "lastAccountId")
      WHERE "id" = ${input.targetId} AND "status" = 'CLAIMED' AND "claimedBy" = ${input.token}
      RETURNING "attempts"`;
    const row = rows[0];
    if (!row) return "lost" as const;
    if (row.attempts < input.maxAttempts) return "requeued" as const;

    // Out of attempts. The row stays locked by this transaction, nobody can claim it meanwhile.
    const text = `${input.maxAttempts} tries without a result${code ? ` — ${code}` : ""}${message ? `: ${message}` : ""}`.slice(0, 500);
    await tx.$executeRaw`
      UPDATE "OrderTarget"
      SET "status" = 'FAILED', "lastCode" = 'MAX_ATTEMPTS', "lastMessage" = ${text}, "doneAt" = ${NOW_UTC}
      WHERE "id" = ${input.targetId}`;
    await tx.$executeRaw`
      UPDATE "Order" SET "failedCount" = "failedCount" + 1, "lastProgressAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC}
      WHERE "id" = ${input.orderId}`;
    await tx.inviteResult.create({
      data: {
        orderId: input.orderId,
        targetId: input.targetId,
        accountId: input.accountId ?? null,
        status: "FAILED",
        errorCode: code || "MAX_ATTEMPTS",
        errorMessage: text,
      },
    });
    return "failed" as const;
  });
}

/** Release every claim one turn still holds (drain, abort). */
export async function releaseTurnClaims(db: Db, orderId: string, token: string) {
  return db.$executeRaw`
    UPDATE "OrderTarget" SET "status" = 'PENDING', "claimedBy" = NULL, "claimedAt" = NULL
    WHERE "orderId" = ${orderId} AND "status" = 'CLAIMED' AND "claimedBy" = ${token}`;
}

/**
 * Claims without a live owner: older than `olderThanSec`, or left by a
 * version that did not record the owner. Never touches a live turn's claim.
 */
export async function releaseStaleClaims(db: Db, orderIds: string[], olderThanSec: number) {
  if (!orderIds.length) return 0;
  return db.$executeRaw`
    UPDATE "OrderTarget" SET "status" = 'PENDING', "claimedBy" = NULL, "claimedAt" = NULL
    WHERE "orderId" = ANY(${orderIds}::text[]) AND "status" = 'CLAIMED'
      AND ("claimedBy" IS NULL OR "claimedAt" IS NULL
           OR "claimedAt" < ${NOW_UTC} - (${olderThanSec}::int * interval '1 second'))`;
}

/** Recompute the counters from the target statuses (self-healing on finish / retry). */
export async function recountOrder(db: Db, orderId: string): Promise<OrderCounters | null> {
  const rows = await db.$queryRaw<OrderCounters[]>`
    WITH c AS (
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE "status" = 'SUCCESS')::int AS s,
        count(*) FILTER (WHERE "status" = 'ALREADY_MEMBER')::int AS m,
        count(*) FILTER (WHERE "status" IN ('PRIVACY', 'INVALID', 'FLOOD', 'FAILED'))::int AS f,
        count(*) FILTER (WHERE "status" = 'SKIPPED')::int AS sk
      FROM "OrderTarget" WHERE "orderId" = ${orderId}
    )
    UPDATE "Order" o
    SET "totalTargets" = c.total, "successCount" = c.s, "memberCount" = c.m,
        "failedCount" = c.f, "skippedCount" = c.sk, "updatedAt" = ${NOW_UTC}
    FROM c
    WHERE o."id" = ${orderId}
    RETURNING o."status"::text AS "status", o."successCount", o."memberCount", o."failedCount", o."skippedCount",
              o."totalTargets", o."waitCode", o."waitUntil"`;
  return rows[0] ?? null;
}

export async function orderCounters(db: Db, orderId: string): Promise<OrderCounters | null> {
  return db.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      successCount: true,
      memberCount: true,
      failedCount: true,
      skippedCount: true,
      totalTargets: true,
      waitCode: true,
      waitUntil: true,
    },
  });
}

/** Pending targets by kind (one query per round). */
export async function pendingByKind(db: Db, orderId: string) {
  const rows = await db.orderTarget.groupBy({
    by: ["kind"],
    where: { orderId, status: "PENDING" },
    _count: { _all: true },
  });
  const out = { USERNAME: 0, PHONE: 0, total: 0 };
  for (const r of rows) {
    out[r.kind] = r._count._all;
    out.total += r._count._all;
  }
  return out;
}

type GroupIdentity = { groupRef: string | null; groupKey: string | null };

function groupFilter(g: GroupIdentity) {
  const or: Array<{ groupRef: string } | { groupKey: string }> = [];
  if (g.groupRef) or.push({ groupRef: g.groupRef });
  if (g.groupKey) or.push({ groupKey: g.groupKey });
  return or;
}

/**
 * Is the account inside this group because one of OUR earlier orders or
 * collections put it there (and its leave was never confirmed)? Then the group
 * is ours to leave too — only groups the account joined on its own are kept.
 */
export async function joinedByUsBefore(db: Db, accountId: string, group: GroupIdentity, exclude: { orderId?: string; collectionId?: string } = {}) {
  const or = groupFilter(group);
  if (!or.length) return false;
  const [orders, collections] = await Promise.all([
    db.orderAccount.count({
      where: { accountId, joinedByUs: true, leftAt: null, ...(exclude.orderId ? { orderId: { not: exclude.orderId } } : {}), order: { OR: or } },
    }),
    db.collection.count({
      where: { accountId, joinedByUs: true, leftAt: null, ...(exclude.collectionId ? { id: { not: exclude.collectionId } } : {}), OR: or },
    }),
  ]);
  return orders + collections > 0;
}

/** The account is out of the group: close every open membership of ours in it (stops their leave jobs). */
export async function markLeftEverywhere(db: Db, accountId: string, group: GroupIdentity) {
  const or = groupFilter(group);
  if (!or.length) return;
  const leftAt = new Date();
  await db.orderAccount.updateMany({ where: { accountId, leftAt: null, order: { OR: or } }, data: { leftAt } });
  await db.collection.updateMany({ where: { accountId, leftAt: null, OR: or }, data: { leftAt } });
}
