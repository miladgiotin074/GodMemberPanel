import type { FastifyPluginAsync } from "fastify";
import { prisma, type Prisma } from "@gmp/db";

/** Audit trail of admin actions (super admins). */
const auditRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);
  app.addHook("preHandler", app.requireSuperAdmin);

  app.get("/", async (req) => {
    const q = req.query as { cursor?: string; limit?: string; action?: string; adminId?: string; targetId?: string };
    const take = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const where: Prisma.AdminActionWhereInput = {
      ...(q.action ? { action: { startsWith: q.action } } : {}),
      ...(q.adminId ? { adminId: q.adminId } : {}),
      ...(q.targetId ? { targetId: q.targetId } : {}),
    };
    const rows = await prisma.adminAction.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    return { actions: page, nextCursor: hasMore ? page[page.length - 1].id : null };
  });
};

export default auditRoutes;
