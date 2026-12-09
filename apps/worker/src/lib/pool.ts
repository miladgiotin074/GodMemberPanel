import { prisma } from "@gmp/db";
import { getSettings } from "./settings";

/** Attach extra healthy accounts to an order that still has pending targets */
export async function attachMoreAccounts(orderId: string, want: number) {
  if (want <= 0) return 0;
  const settings = await getSettings();
  const now = new Date();
  const existing = await prisma.orderAccount.findMany({
    where: { orderId },
    select: { accountId: true },
  });
  const exclude = new Set(existing.map((e) => e.accountId));

  const candidates = await prisma.account.findMany({
    where: {
      status: { in: ["ACTIVE", "COOLING", "FLOOD_WAIT"] },
      id: { notIn: [...exclude] },
      AND: [
        { OR: [{ floodWaitUntil: null }, { floodWaitUntil: { lte: now } }] },
        { OR: [{ coolingUntil: null }, { coolingUntil: { lte: now } }] },
      ],
    },
    orderBy: [{ lastUsedAt: "asc" }, { invitesHour: "asc" }],
    take: Math.min(want, settings.maxAccountsPerOrder),
  });

  if (!candidates.length) return 0;

  await prisma.orderAccount.createMany({
    data: candidates.map((a) => ({ orderId, accountId: a.id })),
    skipDuplicates: true,
  });

  return candidates.length;
}
