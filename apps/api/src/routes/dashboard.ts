import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { countAvailableAccounts } from "../lib/accounts";

const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async () => {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [accountStats, orderStats, recentOrders, todayInvites, availableAccounts, settings] = await Promise.all([
      prisma.account.groupBy({ by: ["status"], _count: true }),
      prisma.order.groupBy({ by: ["status"], _count: true }),
      prisma.order.findMany({
        orderBy: { createdAt: "desc" },
        take: 6,
        select: {
          id: true,
          title: true,
          groupTitle: true,
          groupLink: true,
          status: true,
          totalTargets: true,
          successCount: true,
          failedCount: true,
          skippedCount: true,
          createdAt: true,
        },
      }),
      prisma.inviteResult.groupBy({
        by: ["status"],
        where: { createdAt: { gte: todayStart } },
        _count: true,
      }),
      countAvailableAccounts(),
      prisma.settings.findUnique({ where: { id: 1 }, select: { apiId: true, apiHash: true } }),
    ]);

    const accountMap = Object.fromEntries(accountStats.map((s) => [s.status, s._count])) as Record<string, number>;
    const orderMap = Object.fromEntries(orderStats.map((s) => [s.status, s._count])) as Record<string, number>;
    const todayMap = Object.fromEntries(todayInvites.map((s) => [s.status, s._count])) as Record<string, number>;
    const invitesToday = (todayMap.SUCCESS || 0) + (todayMap.ALREADY_MEMBER || 0);
    const attemptsToday = Object.values(todayMap).reduce((a, b) => a + b, 0);

    return {
      totalAccounts: Object.values(accountMap).reduce((a, b) => a + b, 0),
      availableAccounts,
      runningOrders: (orderMap.RUNNING || 0) + (orderMap.QUEUED || 0),
      invitesToday,
      attemptsToday,
      successRateToday: attemptsToday ? Math.round((invitesToday / attemptsToday) * 100) : null,
      accountStats: accountMap,
      orderStats: orderMap,
      recentOrders,
      setupIssues: [
        ...(!settings?.apiId || !settings?.apiHash ? ["API_CREDENTIALS"] : []),
        ...(Object.values(accountMap).reduce((a, b) => a + b, 0) === 0 ? ["NO_ACCOUNTS"] : []),
      ],
    };
  });
};

export default dashboardRoutes;
