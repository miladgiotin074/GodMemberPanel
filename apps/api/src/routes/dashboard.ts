import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";

const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async () => {
    const [
      accountStats,
      orderStats,
      runningOrders,
      recentOrders,
      invitesToday,
      totalAccounts,
    ] = await Promise.all([
      prisma.account.groupBy({ by: ["status"], _count: true }),
      prisma.order.groupBy({ by: ["status"], _count: true }),
      prisma.order.count({ where: { status: { in: ["RUNNING", "QUEUED"] } } }),
      prisma.order.findMany({
        orderBy: { createdAt: "desc" },
        take: 8,
        select: {
          id: true,
          title: true,
          status: true,
          totalTargets: true,
          successCount: true,
          failedCount: true,
          createdAt: true,
        },
      }),
      prisma.inviteResult.count({
        where: {
          status: "SUCCESS",
          createdAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) },
        },
      }),
      prisma.account.count(),
    ]);

    return {
      totalAccounts,
      runningOrders,
      invitesToday,
      accountStats: Object.fromEntries(accountStats.map((s) => [s.status, s._count])),
      orderStats: Object.fromEntries(orderStats.map((s) => [s.status, s._count])),
      recentOrders,
    };
  });
};

export default dashboardRoutes;
