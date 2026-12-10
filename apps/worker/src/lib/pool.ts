import { findAvailableAccounts, getPoolSnapshot, nextAvailabilityFrom, prisma, USABLE_ACCOUNT_STATUSES } from "@gmp/db";
import { LOCK_TTL } from "@gmp/shared";
import { getSettings } from "./settings";
import { lockedAccounts } from "./locks";
import { redis } from "./redis";

export const poolSnapshot = () => getPoolSnapshot(prisma, redis, LOCK_TTL.poolSnapshotSec);

/**
 * Attach up to `want` more accounts that could start right now (not busy in
 * another order), never going past the order's account budget. Accounts are only
 * a candidate list: one joins the group only once it has claimed a target.
 */
export async function attachMoreAccounts(orderId: string, want: number, budget: number) {
  if (want <= 0) return 0;
  const settings = await getSettings();
  const existing = await prisma.orderAccount.findMany({ where: { orderId }, select: { accountId: true } });
  const limit = Math.min(want, Math.max(0, budget - existing.length));
  if (limit <= 0) return 0;

  const usable = await findAvailableAccounts(prisma, settings, {
    limit,
    excludeIds: existing.map((e) => e.accountId),
    needsJoin: true,
    snapshot: await poolSnapshot(),
    isLocked: (ids) => lockedAccounts(redis, ids),
  });
  if (!usable.length) return 0;

  const res = await prisma.orderAccount.createMany({
    data: usable.map((a) => ({ orderId, accountId: a.id })),
    skipDuplicates: true,
  });
  return res.count;
}

/** When one of these accounts (or, without ids, any account of the pool) can work again. */
export async function nextAccountAvailableAt(accountIds?: string[]) {
  const settings = await getSettings();
  let rows = await poolSnapshot();
  if (accountIds) {
    const ids = new Set(accountIds);
    rows = rows.filter((r) => ids.has(r.id));
  }
  return nextAvailabilityFrom(rows, settings);
}

/** Any account in the pool that could ever work again (not dead / banned / disabled / deleted)? */
export async function hasUsableAccounts() {
  const n = await prisma.account.count({ where: { status: { in: USABLE_ACCOUNT_STATUSES as never }, deletedAt: null } });
  return n > 0;
}
