import type { FastifyRequest } from "fastify";
import { prisma, type Prisma } from "@gmp/db";

/** Record an admin action (never fails the request). */
export async function audit(
  req: FastifyRequest,
  action: string,
  target?: { type?: string; id?: string | null },
  details?: Record<string, unknown>,
) {
  try {
    const user = req.user as { sub?: string; telegramId?: string } | undefined;
    let adminName: string | null = null;
    if (user?.sub) {
      const admin = await prisma.admin.findUnique({ where: { id: user.sub }, select: { displayName: true, username: true, telegramId: true } });
      adminName = admin ? admin.displayName || (admin.username ? `@${admin.username}` : admin.telegramId) : null;
    }
    await prisma.adminAction.create({
      data: {
        adminId: user?.sub ?? null,
        adminName,
        action,
        targetType: target?.type ?? null,
        targetId: target?.id ?? null,
        details: details ? (details as Prisma.InputJsonValue) : undefined,
      },
    });
  } catch (err) {
    req.log.warn({ err }, "audit write failed");
  }
}
