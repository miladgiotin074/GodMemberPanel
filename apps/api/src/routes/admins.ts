import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { addAdminSchema } from "@gmp/shared";
import { forgetAdmin } from "../plugins/auth";

const adminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);
  app.addHook("preHandler", app.requireSuperAdmin);

  async function otherActiveSuperAdmins(excludeId: string) {
    return prisma.admin.count({ where: { role: "SUPER_ADMIN", isActive: true, id: { not: excludeId } } });
  }

  app.get("/", async () => {
    const admins = await prisma.admin.findMany({ orderBy: [{ role: "desc" }, { createdAt: "asc" }] });
    return { admins };
  });

  app.post("/", async (req, reply) => {
    const parsed = addAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const username = parsed.data.username?.trim().replace(/^@/, "") || undefined;
    const admin = await prisma.admin.upsert({
      where: { telegramId: parsed.data.telegramId },
      create: {
        telegramId: parsed.data.telegramId,
        username,
        displayName: parsed.data.displayName,
        role: parsed.data.role,
        isActive: true,
      },
      update: {
        ...(username ? { username } : {}),
        ...(parsed.data.displayName ? { displayName: parsed.data.displayName } : {}),
        role: parsed.data.role,
        isActive: true,
      },
    });
    forgetAdmin(admin.telegramId);
    return { admin };
  });

  app.patch("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { isActive?: boolean; role?: "SUPER_ADMIN" | "ADMIN" };
    if (body.role && !["SUPER_ADMIN", "ADMIN"].includes(body.role)) {
      return reply.code(400).send({ error: "Invalid role" });
    }
    const target = await prisma.admin.findUnique({ where: { id } });
    if (!target) return reply.code(404).send({ error: "Not found" });

    const losesSuper =
      target.role === "SUPER_ADMIN" &&
      target.isActive &&
      (body.isActive === false || (body.role && body.role !== "SUPER_ADMIN"));
    if (id === req.user.sub && losesSuper) {
      return reply.code(400).send({ error: "You cannot demote or disable yourself" });
    }
    if (losesSuper && (await otherActiveSuperAdmins(id)) === 0) {
      return reply.code(400).send({ error: "At least one active super admin is required" });
    }

    const admin = await prisma.admin.update({
      where: { id },
      data: {
        ...(typeof body.isActive === "boolean" ? { isActive: body.isActive } : {}),
        ...(body.role ? { role: body.role } : {}),
      },
    });
    forgetAdmin(admin.telegramId);
    return { admin };
  });

  app.delete("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === req.user.sub) {
      return reply.code(400).send({ error: "Cannot delete yourself" });
    }
    const target = await prisma.admin.findUnique({ where: { id } });
    if (!target) return reply.code(404).send({ error: "Not found" });
    if (target.role === "SUPER_ADMIN" && target.isActive && (await otherActiveSuperAdmins(id)) === 0) {
      return reply.code(400).send({ error: "At least one active super admin is required" });
    }
    await prisma.admin.delete({ where: { id } });
    forgetAdmin(target.telegramId);
    return { ok: true };
  });
};

export default adminRoutes;
