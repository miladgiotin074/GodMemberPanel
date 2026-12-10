import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { checkInitData, findActiveAdmin, isEnvAdmin } from "../lib/auth";
import { config } from "../config";
import { fail } from "../lib/errors";
import { rateLimit } from "../lib/rate-limit";

function publicAdmin(admin: { id: string; telegramId: string; username: string | null; displayName: string | null; role: string }) {
  return {
    id: admin.id,
    telegramId: admin.telegramId,
    username: admin.username,
    displayName: admin.displayName,
    role: admin.role,
  };
}

const authRoutes: FastifyPluginAsync = async (app) => {
  // Brute force / replay protection: 10 logins a minute per IP
  const loginLimit = rateLimit("auth", 10, 60);

  app.post("/telegram", { preHandler: loginLimit }, async (req, reply) => {
    const body = req.body as { initData?: string };
    if (!body?.initData) return fail(reply, 400, "INVALID_INIT_DATA");
    if (!config.botToken) return fail(reply, 503, "BOT_NOT_CONFIGURED");

    // A signed initData is accepted for one hour after Telegram issued it
    const checked = checkInitData(body.initData, config.botToken, 3600);
    if (!checked.ok) return fail(reply, 401, checked.reason);
    const user = checked.user;
    const displayName = [user.first_name, user.last_name].filter(Boolean).join(" ") || null;

    let admin = await findActiveAdmin(user.id);
    if (!admin && isEnvAdmin(String(user.id))) {
      // Admins from .env are always active super admins
      admin = await prisma.admin.upsert({
        where: { telegramId: String(user.id) },
        create: { telegramId: String(user.id), username: user.username, displayName, role: "SUPER_ADMIN" },
        update: { isActive: true, role: "SUPER_ADMIN" },
      });
    }
    if (!admin) return fail(reply, 403, "NOT_ADMIN");

    admin = await prisma.admin.update({
      where: { id: admin.id },
      data: { username: user.username ?? admin.username, displayName: displayName || admin.displayName },
    });

    const token = await reply.jwtSign({ sub: admin.id, telegramId: admin.telegramId, role: admin.role });
    return { token, admin: publicAdmin(admin) };
  });

  app.get("/me", { preHandler: [app.authenticate] }, async (req, reply) => {
    const admin = await prisma.admin.findUnique({ where: { id: req.user.sub } });
    if (!admin) return fail(reply, 401, "UNAUTHORIZED");
    return { admin: { ...publicAdmin(admin), notify: admin.notify, envLocked: isEnvAdmin(admin.telegramId) } };
  });

  /** Local/dev login when Telegram WebApp is unavailable — never in production */
  app.post("/dev", { preHandler: loginLimit }, async (req, reply) => {
    if (process.env.ALLOW_DEV_LOGIN !== "true" || config.isProduction) return fail(reply, 404, "DEV_LOGIN_DISABLED");
    const body = req.body as { telegramId?: string };
    const telegramId = body.telegramId || config.adminTelegramIds[0] || "10001";
    const admin = await prisma.admin.upsert({
      where: { telegramId: String(telegramId) },
      create: { telegramId: String(telegramId), displayName: "Dev Admin", role: "SUPER_ADMIN", isActive: true },
      update: { isActive: true, role: "SUPER_ADMIN" },
    });
    const token = await reply.jwtSign({ sub: admin.id, telegramId: admin.telegramId, role: admin.role });
    return { token, admin: publicAdmin(admin) };
  });
};

export default authRoutes;
