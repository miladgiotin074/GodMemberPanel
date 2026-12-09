import fp from "fastify-plugin";
import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { findActiveAdmin, validateInitData } from "../lib/auth";
import { config } from "../config";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; telegramId: string; role: string };
    user: { sub: string; telegramId: string; role: string };
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

const authPlugin: FastifyPluginAsync = fp(async (app) => {
  app.decorate("authenticate", async (req, reply) => {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      try {
        await req.jwtVerify();
        return;
      } catch {
        /* fall through to initData */
      }
    }

    const initData = req.headers["x-telegram-init-data"];
    if (typeof initData === "string" && initData) {
      const user = validateInitData(initData, config.botToken);
      if (!user) {
        return reply.code(401).send({ error: "Invalid Telegram initData" });
      }
      const admin = await findActiveAdmin(user.id);
      if (!admin) {
        return reply.code(403).send({ error: "Not an admin" });
      }
      req.user = { sub: admin.id, telegramId: admin.telegramId, role: admin.role };
      return;
    }

    return reply.code(401).send({ error: "Unauthorized" });
  });
}, { name: "gmp-auth" });

export default authPlugin;
