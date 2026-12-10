import fp from "fastify-plugin";
import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { findActiveAdmin, validateInitData } from "../lib/auth";
import { config } from "../config";
import { ERROR_FA } from "@gmp/shared";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; telegramId: string; role: string };
    user: { sub: string; telegramId: string; role: string };
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireSuperAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

type CachedAdmin = { at: number; admin: { id: string; telegramId: string; role: string } | null };

/**
 * A JWT alone is not enough: an admin that was switched off or demoted must
 * lose access right away, so the admin row is re-checked (cached briefly).
 */
const adminCache = new Map<string, CachedAdmin>();
const ADMIN_CACHE_MS = 15_000;

export function forgetAdmin(telegramId?: string) {
  if (telegramId) adminCache.delete(telegramId);
  else adminCache.clear();
}

async function loadAdmin(telegramId: string) {
  const hit = adminCache.get(telegramId);
  if (hit && Date.now() - hit.at < ADMIN_CACHE_MS) return hit.admin;
  const row = await findActiveAdmin(telegramId);
  const admin = row ? { id: row.id, telegramId: row.telegramId, role: row.role } : null;
  adminCache.set(telegramId, { at: Date.now(), admin });
  return admin;
}

const authPlugin: FastifyPluginAsync = fp(
  async (app) => {
    app.decorate("authenticate", async (req: FastifyRequest, reply: FastifyReply) => {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith("Bearer ")) {
        try {
          const payload = await req.jwtVerify<{ sub: string; telegramId: string; role: string }>();
          const admin = await loadAdmin(payload.telegramId);
          if (admin) {
            req.user = { sub: admin.id, telegramId: admin.telegramId, role: admin.role };
            return;
          }
        } catch {
          /* expired / invalid — fall through to initData */
        }
      }

      const initData = req.headers["x-telegram-init-data"];
      if (typeof initData === "string" && initData) {
        const user = validateInitData(initData, config.botToken);
        if (!user) {
          return reply.code(401).send({ error: ERROR_FA.INVALID_INIT_DATA, code: "INVALID_INIT_DATA" });
        }
        const admin = await loadAdmin(String(user.id));
        if (!admin) {
          return reply.code(403).send({ error: ERROR_FA.NOT_ADMIN, code: "NOT_ADMIN" });
        }
        req.user = { sub: admin.id, telegramId: admin.telegramId, role: admin.role };
        // Hand out a fresh token so the client can stop sending initData
        const token = await reply.jwtSign({ sub: admin.id, telegramId: admin.telegramId, role: admin.role });
        reply.header("x-access-token", token);
        return;
      }

      return reply.code(401).send({ error: ERROR_FA.UNAUTHORIZED, code: "UNAUTHORIZED" });
    });

    app.decorate("requireSuperAdmin", async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.user?.role !== "SUPER_ADMIN") {
        return reply.code(403).send({ error: ERROR_FA.SUPER_ADMIN_ONLY, code: "SUPER_ADMIN_ONLY" });
      }
    });
  },
  { name: "gmp-auth" },
);

export default authPlugin;
