/**
 * Collected users: unique in the whole database (Telegram id and username),
 * never someone already targeted by an order, on the blacklist or known as
 * privacy-restricted / invalid. Each one goes into one order only.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { NOW_UTC } from "./sql";

type Db = PrismaClient | Prisma.TransactionClient;

export interface CollectCandidate {
  tgUserId: string;
  username: string;
  lastSeen: string;
  lastSeenAt: Date | null;
}

export const usernameKey = (username: string) => `u:${username.replace(/^@/, "").toLowerCase()}`;

/** Store the new ones; returns how many were stored and how many already existed somewhere. */
export async function storeCollected(db: Db, collectionId: string, candidates: CollectCandidate[]) {
  // One row per user and per username inside the batch
  const byId = new Map<string, CollectCandidate>();
  const keys = new Set<string>();
  for (const c of candidates) {
    const k = usernameKey(c.username);
    if (byId.has(c.tgUserId) || keys.has(k)) continue;
    byId.set(c.tgUserId, c);
    keys.add(k);
  }
  const list = [...byId.values()];
  if (!list.length) return { inserted: 0, duplicates: candidates.length };

  const keyList = list.map((c) => usernameKey(c.username));
  // Usernames typed into orders keep their case: check the given form and lowercase (indexed)
  const variants = [...new Set(list.flatMap((c) => [c.username, c.username.toLowerCase()]))];
  const [black, memory, targets] = await Promise.all([
    db.blacklist.findMany({ where: { key: { in: keyList } }, select: { key: true } }),
    db.targetMemory.findMany({ where: { key: { in: keyList } }, select: { key: true } }),
    db.orderTarget.findMany({ where: { kind: "USERNAME", value: { in: variants } }, select: { value: true }, distinct: ["value"] }),
  ]);
  const taken = new Set<string>([...black.map((b) => b.key), ...memory.map((m) => m.key), ...targets.map((t) => usernameKey(t.value))]);

  const fresh = list.filter((c) => !taken.has(usernameKey(c.username)));
  let inserted = 0;
  if (fresh.length) {
    // Unique tgUserId + key: a user another collection already has is skipped here
    const res = await db.collectedUser.createMany({
      data: fresh.map((c) => ({
        collectionId,
        tgUserId: c.tgUserId,
        username: c.username,
        key: usernameKey(c.username),
        lastSeen: c.lastSeen,
        lastSeenAt: c.lastSeenAt,
      })),
      skipDuplicates: true,
    });
    inserted = res.count;
  }
  return { inserted, duplicates: candidates.length - inserted };
}

/** Unused collected users (all collections, or one). */
export async function countUnusedCollected(db: Db, collectionId?: string | null) {
  return db.collectedUser.count({ where: { usedAt: null, ...(collectionId ? { collectionId } : {}) } });
}

/**
 * Take up to `count` unused users (oldest first) and mark them used by the
 * order — inside the order's transaction, so two orders never get the same user.
 */
export async function takeCollected(db: Db, orderId: string, count: number, collectionId?: string | null) {
  const filter = collectionId ? Prisma.sql`AND "collectionId" = ${collectionId}` : Prisma.empty;
  return db.$queryRaw<Array<{ username: string }>>`
    UPDATE "CollectedUser" SET "usedAt" = ${NOW_UTC}, "usedOrderId" = ${orderId}
    WHERE "id" IN (
      SELECT "id" FROM "CollectedUser"
      WHERE "usedAt" IS NULL ${filter}
      ORDER BY "collectedAt" ASC, "id" ASC
      LIMIT ${count}::int
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "username"`;
}
