import Fastify, { type FastifyError } from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import { prisma } from "@gmp/db";
import { config } from "./config";
import { ensureBootstrapAdmins } from "./lib/auth";
import { ensureSettings } from "./lib/settings";
import { closeProgressBus } from "./lib/progress-bus";
import { redis } from "./lib/redis";
import authPlugin from "./plugins/auth";
import authRoutes from "./routes/auth";
import accountRoutes from "./routes/accounts";
import orderRoutes from "./routes/orders";
import settingsRoutes from "./routes/settings";
import adminRoutes from "./routes/admins";
import dashboardRoutes from "./routes/dashboard";
import { getBotState, startBot, stopBot } from "./bot";

async function main() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL || "info" },
    bodyLimit: 8 * 1024 * 1024,
    trustProxy: true,
  });

  // Bodyless POST/DELETE requests that still send Content-Type: application/json
  // must not be rejected with FST_ERR_CTP_EMPTY_JSON_BODY.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = typeof body === "string" ? body.trim() : "";
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new Error("Invalid JSON body") as FastifyError;
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.setErrorHandler((err: FastifyError & { code?: string }, req, reply) => {
    // Prisma known request errors
    if (err.code === "P2025") return reply.code(404).send({ error: "Not found" });
    if (err.code === "P2002") return reply.code(409).send({ error: "Already exists" });
    if (err.code === "P2003") return reply.code(409).send({ error: "Still in use" });
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? "Internal server error" : err.message });
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
    exposedHeaders: ["x-access-token"],
  });

  if (config.jwtSecret === "dev-secret-change-me" && process.env.NODE_ENV === "production") {
    app.log.warn("JWT_SECRET is the default value — set a long random secret in .env");
  }

  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: "7d" } });
  await app.register(authPlugin);

  app.get("/health", async () => ({ ok: true, service: "api", bot: getBotState() }));

  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(dashboardRoutes, { prefix: "/api/dashboard" });
  await app.register(accountRoutes, { prefix: "/api/accounts" });
  await app.register(orderRoutes, { prefix: "/api/orders" });
  await app.register(settingsRoutes, { prefix: "/api/settings" });
  await app.register(adminRoutes, { prefix: "/api/admins" });

  await ensureBootstrapAdmins();
  await ensureSettings();
  await startBot();

  await app.listen({ port: config.port, host: config.host });
  app.log.info(`[api] listening on http://${config.host}:${config.port}`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`[api] ${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await stopBot();
      await app.close();
      await closeProgressBus();
      await redis.quit().catch(() => undefined);
      await prisma.$disconnect();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
