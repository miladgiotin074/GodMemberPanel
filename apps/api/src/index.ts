import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import { config } from "./config";
import { ensureBootstrapAdmins } from "./lib/auth";
import { ensureSettings } from "./lib/settings";
import authPlugin from "./plugins/auth";
import authRoutes from "./routes/auth";
import accountRoutes from "./routes/accounts";
import orderRoutes from "./routes/orders";
import settingsRoutes from "./routes/settings";
import adminRoutes from "./routes/admins";
import dashboardRoutes from "./routes/dashboard";
import { getBotState, startBot } from "./bot";

async function main() {
  const app = Fastify({ logger: true });

  await app.register(cors, {
    origin: true,
    credentials: true,
    exposedHeaders: ["x-access-token"],
  });

  await app.register(jwt, { secret: config.jwtSecret });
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
  console.log(`[api] listening on http://${config.host}:${config.port}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
