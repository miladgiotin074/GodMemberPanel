import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { addAdminSchema } from "@gmp/shared";
import { forgetAdmin } from "../plugins/auth";
import { isEnvAdmin } from "../lib/auth";
import { fail, validationFail } from "../lib/errors";
import { audit } from "../lib/audit";

const adminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  async function otherActiveSuperAdmins(excludeId: string) {
    return prisma.admin.count({ where: { role: "SUPER_ADMIN", isActive: true, id: { not: excludeId } } });
  }

  /** Every admin may switch their own notifications on / off */
  app.patch("/me", async (req) => {
    const body = (req.body || {}) as { notify?: boolean };
    const admin = await prisma.admin.update({
      where: { id: req.user.sub },
      data: typeof body.notify === "boolean" ? { notify: body.notify } : {},
    });
    return { admin: { id: admin.id, notify: admin.notify } };
  });

  app.register(async (superOnly) => {
    superOnly.addHook("preHandler", app.requireSuperAdmin);

    superOnly.get("/", async () => {
      const admins = await prisma.admin.findMany({ orderBy: [{ role: "desc" }, { createdAt: "asc" }] });
      return { admins: admins.map((a) => ({ ...a, envLocked: isEnvAdmin(a.telegramId) })) };
    });

    /** Create only — an existing admin is never silently changed (use PATCH for that) */
    superOnly.post("/", async (req, reply) => {
      const parsed = addAdminSchema.safeParse(req.body);
      if (!parsed.success) return validationFail(reply, parsed.error);
      const existing = await prisma.admin.findUnique({ where: { telegramId: parsed.data.telegramId } });
      if (existing) return fail(reply, 409, "ADMIN_EXISTS", { id: existing.id });
      const username = parsed.data.username?.trim().replace(/^@/, "") || undefined;
      const admin = await prisma.admin.create({
        data: {
          telegramId: parsed.data.telegramId,
          username,
          displayName: parsed.data.displayName?.trim() || null,
          role: parsed.data.role,
          isActive: true,
        },
      });
      forgetAdmin(admin.telegramId);
      await audit(req, "admin.create", { type: "admin", id: admin.id }, { telegramId: admin.telegramId, role: admin.role });
      return { admin: { ...admin, envLocked: isEnvAdmin(admin.telegramId) } };
    });

    superOnly.patch("/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = (req.body || {}) as { isActive?: boolean; role?: "SUPER_ADMIN" | "ADMIN"; notify?: boolean };
      if (body.role && !["SUPER_ADMIN", "ADMIN"].includes(body.role)) return fail(reply, 400, "VALIDATION", { fields: { role: "SUPER_ADMIN | ADMIN" } });
      const target = await prisma.admin.findUnique({ where: { id } });
      if (!target) return fail(reply, 404, "NOT_FOUND");

      const losesSuper =
        target.role === "SUPER_ADMIN" && target.isActive && (body.isActive === false || (body.role && body.role !== "SUPER_ADMIN"));
      // .env admins are re-activated as super admins on every start: refuse instead of pretending
      if (isEnvAdmin(target.telegramId) && (losesSuper || body.isActive === false)) return fail(reply, 400, "ENV_ADMIN_LOCKED");
      if (id === req.user.sub && losesSuper) return fail(reply, 400, "SELF_DEMOTE");
      if (losesSuper && (await otherActiveSuperAdmins(id)) === 0) return fail(reply, 400, "LAST_SUPER_ADMIN");

      const admin = await prisma.admin.update({
        where: { id },
        data: {
          ...(typeof body.isActive === "boolean" ? { isActive: body.isActive } : {}),
          ...(body.role ? { role: body.role } : {}),
          ...(typeof body.notify === "boolean" ? { notify: body.notify } : {}),
        },
      });
      forgetAdmin(admin.telegramId);
      await audit(req, "admin.update", { type: "admin", id }, body as Record<string, unknown>);
      return { admin: { ...admin, envLocked: isEnvAdmin(admin.telegramId) } };
    });

    superOnly.delete("/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      if (id === req.user.sub) return fail(reply, 400, "CANNOT_DELETE_SELF");
      const target = await prisma.admin.findUnique({ where: { id } });
      if (!target) return fail(reply, 404, "NOT_FOUND");
      if (isEnvAdmin(target.telegramId)) return fail(reply, 400, "ENV_ADMIN_LOCKED");
      if (target.role === "SUPER_ADMIN" && target.isActive && (await otherActiveSuperAdmins(id)) === 0) {
        return fail(reply, 400, "LAST_SUPER_ADMIN");
      }
      await prisma.admin.delete({ where: { id } });
      forgetAdmin(target.telegramId);
      await audit(req, "admin.delete", { type: "admin", id }, { telegramId: target.telegramId });
      return { ok: true };
    });
  });
};

export default adminRoutes;
