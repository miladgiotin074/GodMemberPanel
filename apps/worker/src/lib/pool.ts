import { findAvailableAccounts, nextAvailabilityAt, prisma } from "@gmp/db";
import { getSettings } from "./settings";

/**
 * Attach up to `want` more accounts that could start right now, never going
 * past the order's account budget. Accounts are only a candidate list: one
 * joins the group only once it has claimed a target.
 */
export async function attachMoreAccounts(orderId: string, want: number, budget: number) {
  if (want <= 0) return 0;
  const settings = await getSettings();
  const existing = await prisma.orderAccount.findMany({ where: { orderId }, select: { accountId: true } });
  const room = Math.max(0, budget - existing.length);
  const limit = Math.min(want, room);
  if (limit <= 0) return 0;

  const usable = await findAvailableAccounts(prisma, settings, {
    limit,
    excludeIds: existing.map((e) => e.accountId),
    needsJoin: true,
  });
  if (!usable.length) return 0;

  const res = await prisma.orderAccount.createMany({
    data: usable.map((a) => ({ orderId, accountId: a.id })),
    skipDuplicates: true,
  });
  return res.count;
}

export async function nextAccountAvailableAt() {
  return nextAvailabilityAt(prisma);
}

/** Any account in the pool that could ever work again (not dead / banned / disabled)? */
export async function hasUsableAccounts() {
  const n = await prisma.account.count({ where: { status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] } } });
  return n > 0;
}
