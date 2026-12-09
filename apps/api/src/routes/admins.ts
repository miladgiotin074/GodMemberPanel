import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { addAdminSchema } from "@gmp/shared";

const adminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async (req, reply) => {
    if (req.user.role !== "SUPER_ADMIN") {
      return reply.code(403).send({ error: "Forbidden" });
    }
    const admins = await prisma.admin.findMany({ orderBy: { createdAt: "asc" } });
    return { admins };
  });

  app.post("/", async (req, reply) => {
    if (req.user.role !== "SUPER_ADMIN") {
      return reply.code(403).send({ error: "Forbidden" });
    }
    const parsed = addAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const admin = await prisma.admin.upsert({
      where: { telegramId: parsed.data.telegramId },
      create: {
        telegramId: parsed.data.telegramId,
        username: parsed.data.username,
        displayName: parsed.data.displayName,
        role: parsed.data.role,
        isActive: true,
      },
      update: {
        username: parsed.data.username,
        displayName: parsed.data.displayName,
        role: parsed.data.role,
        isActive: true,
      },
    });

    return { admin };
  });

  app.patch("/:id", async (req, reply) => {
    if (req.user.role !== "SUPER_ADMIN") {
      return reply.code(403).send({ error: "Forbidden" });
    }
    const { id } = req.params as { id: string };
    const body = req.body as { isActive?: boolean; role?: "SUPER_ADMIN" | "ADMIN" };
    const admin = await prisma.admin.update({
      where: { id },
      data: {
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        ...(body.role ? { role: body.role } : {}),
      },
    });
    return { admin };
  });

  app.delete("/:id", async (req, reply) => {
    if (req.user.role !== "SUPER_ADMIN") {
      return reply.code(403).send({ error: "Forbidden" });
    }
    const { id } = req.params as { id: string };
    if (id === req.user.sub) {
      return reply.code(400).send({ error: "Cannot delete yourself" });
    }
    await prisma.admin.delete({ where: { id } });
    return { ok: true };
  });
};

export default adminRoutes;
