// Must be first: loads .env before anything reads process.env (Prisma pool settings)
import { allowedOrigins, config, DEFAULT_JWT_SECRET } from "./config";
import Fastify, { type FastifyError } from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import { prisma } from "@gmp/db";
import { ERROR_FA, LOCK_KEYS } from "@gmp/shared";
import { ensureBootstrapAdmins } from "./lib/auth";
import { ensureSettings } from "./lib/settings";
import { closeProgressBus } from "./lib/progress-bus";
import { redis } from "./lib/redis";
import { closeQueues } from "./lib/queue";
import authPlugin from "./plugins/auth";
import authRoutes from "./routes/auth";
import accountRoutes from "./routes/accounts";
import orderRoutes from "./routes/orders";
import settingsRoutes from "./routes/settings";
import adminRoutes from "./routes/admins";
import dashboardRoutes from "./routes/dashboard";
import memoryRoutes from "./routes/memory";
import auditRoutes from "./routes/audit";
import collectionRoutes from "./routes/collections";
import { getBotState, startBot, stopBot } from "./bot";
import { startNotifications, stopNotifications } from "./bot/notify";

async function workerHeartbeat() {
  try {
    const raw = await redis.get(LOCK_KEYS.workerHeartbeat);
    if (!raw) return null;
    const hb = JSON.parse(raw) as { at: number; active?: number };
    return { ageSec: Math.round((Date.now() - hb.at) / 1000), active: hb.active ?? 0 };
  } catch {
    return null;
  }
}

async function main() {
  if (config.isProduction && config.jwtSecret === DEFAULT_JWT_SECRET) {
    console.error("[api] JWT_SECRET is the default value — set a long random secret in .env and restart");
    process.exit(1);
  }

  const app = Fastify({
    // Request lines would log tokens and initData; only warnings / errors are logged
    logger: { level: process.env.LOG_LEVEL || "warn" },
    disableRequestLogging: true,
    bodyLimit: 8 * 1024 * 1024,
    // Only nginx on this machine may tell us the client IP
    trustProxy: ["127.0.0.1", "::1"],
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
      err.code = "INVALID_JSON";
      done(err, undefined);
    }
  });

  app.setErrorHandler((err: FastifyError & { code?: string; details?: unknown }, req, reply) => {
    // Prisma known request errors
    if (err.code === "P2025") return reply.code(404).send({ error: ERROR_FA.NOT_FOUND, code: "NOT_FOUND" });
    if (err.code === "P2002") return reply.code(409).send({ error: ERROR_FA.ALREADY_EXISTS, code: "ALREADY_EXISTS" });
    if (err.code === "P2003") return reply.code(409).send({ error: ERROR_FA.IN_USE, code: "IN_USE" });
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    const code = typeof err.code === "string" && ERROR_FA[err.code] ? err.code : status >= 500 ? "INTERNAL" : "VALIDATION";
    return reply.code(status).send({
      error: status >= 500 ? ERROR_FA.INTERNAL : err.message,
      code,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  });

  const origins = allowedOrigins();
  await app.register(cors, {
    origin: (origin, cb) => {
      // Same-origin requests through nginx carry no Origin header
      if (!origin || origins.includes(origin.replace(/\/+$/, ""))) return cb(null, true);
      cb(null, false);
    },
    credentials: true,
    exposedHeaders: ["x-access-token"],
  });

  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: "7d" } });
  await app.register(authPlugin);

  /** Liveness: the process answers */
  app.get("/health", async () => ({ ok: true, service: "api", bot: getBotState() }));
  /** Readiness: database, Redis and the worker */
  app.get("/health/ready", async (_req, reply) => {
    const [db, rds, worker] = await Promise.all([
      prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false),
      redis.ping().then(() => true).catch(() => false),
      workerHeartbeat(),
    ]);
    const workerOk = Boolean(worker && worker.ageSec < 60);
    const ok = db && rds && workerOk;
    return reply.code(ok ? 200 : 503).send({ ok, db, redis: rds, worker, bot: getBotState() });
  });

  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(dashboardRoutes, { prefix: "/api/dashboard" });
  await app.register(accountRoutes, { prefix: "/api/accounts" });
  await app.register(orderRoutes, { prefix: "/api/orders" });
  await app.register(settingsRoutes, { prefix: "/api/settings" });
  await app.register(adminRoutes, { prefix: "/api/admins" });
  await app.register(memoryRoutes, { prefix: "/api/memory" });
  await app.register(auditRoutes, { prefix: "/api/audit" });
  await app.register(collectionRoutes, { prefix: "/api/collections" });

  await ensureBootstrapAdmins();
  await ensureSettings();
  await startBot();
  startNotifications();

  await app.listen({ port: config.port, host: config.host });
  console.log(`[api] listening on http://${config.host}:${config.port}`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[api] ${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await stopNotifications();
      await stopBot();
      await app.close();
      await closeProgressBus();
      await closeQueues();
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
