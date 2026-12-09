import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { findActiveAdmin, validateInitData } from "../lib/auth";
import { config } from "../config";

const authRoutes: FastifyPluginAsync = async (app) => {
  app.post("/telegram", async (req, reply) => {
    const body = req.body as { initData?: string };
    if (!body?.initData) {
      return reply.code(400).send({ error: "initData required" });
    }

    if (!config.botToken) {
      // Dev fallback when bot token missing: allow bootstrap admins with forged check skipped
      return reply.code(503).send({ error: "BOT_TOKEN not configured" });
    }

    const user = validateInitData(body.initData, config.botToken);
    if (!user) {
      return reply.code(401).send({ error: "Invalid initData" });
    }

    let admin = await findActiveAdmin(user.id);
    if (!admin && config.adminTelegramIds.includes(String(user.id))) {
      admin = await prisma.admin.upsert({
        where: { telegramId: String(user.id) },
        create: {
          telegramId: String(user.id),
          username: user.username,
          displayName: [user.first_name, user.last_name].filter(Boolean).join(" ") || null,
          role: "SUPER_ADMIN",
        },
        update: {
          username: user.username,
          displayName: [user.first_name, user.last_name].filter(Boolean).join(" ") || null,
          isActive: true,
        },
      });
    }

    if (!admin) {
      return reply.code(403).send({ error: "Access denied. You are not an admin." });
    }

    await prisma.admin.update({
      where: { id: admin.id },
      data: {
        username: user.username ?? admin.username,
        displayName:
          [user.first_name, user.last_name].filter(Boolean).join(" ") || admin.displayName,
      },
    });

    const token = await reply.jwtSign({
      sub: admin.id,
      telegramId: admin.telegramId,
      role: admin.role,
    });

    return {
      token,
      admin: {
        id: admin.id,
        telegramId: admin.telegramId,
        username: admin.username,
        displayName: admin.displayName,
        role: admin.role,
      },
    };
  });

  app.get(
    "/me",
    { preHandler: [app.authenticate] },
    async (req) => {
      const admin = await prisma.admin.findUnique({ where: { id: req.user.sub } });
      return { admin };
    },
  );

  /** Local/dev login when Telegram WebApp is unavailable */
  app.post("/dev", async (req, reply) => {
    if (process.env.ALLOW_DEV_LOGIN !== "true") {
      return reply.code(404).send({ error: "Not found" });
    }
    const body = req.body as { telegramId?: string };
    const telegramId = body.telegramId || config.adminTelegramIds[0] || "10001";
    const admin = await prisma.admin.upsert({
      where: { telegramId: String(telegramId) },
      create: {
        telegramId: String(telegramId),
        displayName: "Dev Admin",
        role: "SUPER_ADMIN",
        isActive: true,
      },
      update: { isActive: true, role: "SUPER_ADMIN" },
    });
    const token = await reply.jwtSign({
      sub: admin.id,
      telegramId: admin.telegramId,
      role: admin.role,
    });
    return {
      token,
      admin: {
        id: admin.id,
        telegramId: admin.telegramId,
        username: admin.username,
        displayName: admin.displayName,
        role: admin.role,
      },
    };
  });
};

export default authRoutes;
