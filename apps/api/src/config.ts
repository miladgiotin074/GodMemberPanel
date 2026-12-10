import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

function loadEnv() {
  const candidates = [
    path.resolve(__dirname, "../../../.env"), // apps/api/dist -> repo root
    path.resolve(__dirname, "../../.env"), // apps/api/src -> repo root
    path.resolve(process.cwd(), "../../.env"),
    path.resolve(process.cwd(), ".env"),
    "/opt/god-member-panel/.env",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p, override: true });
      console.log(`[config] loaded env from ${p}`);
      return p;
    }
  }
  dotenv.config();
  console.warn("[config] no .env file found in known paths");
  return null;
}

loadEnv();

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") {
    if (fallback !== undefined) return fallback;
    return "";
  }
  return v.trim();
}

/** BotFather tokens look like 123456789:AA... — strip quotes/spaces users often paste. */
function cleanBotToken(raw: string): string {
  let token = raw.trim();
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    token = token.slice(1, -1).trim();
  }
  token = token.replace(/\s+/g, "");
  if (token.toLowerCase().startsWith("bot") && /^\d+:/.test(token.slice(3))) {
    token = token.slice(3);
  }
  return token;
}

export const config = {
  port: Number(process.env.API_PORT || 4000),
  // Behind nginx: only reachable from the machine itself
  host: process.env.API_HOST || "127.0.0.1",
  jwtSecret: required("JWT_SECRET", "dev-secret-change-me"),
  corsOrigin: required("CORS_ORIGIN", "http://localhost:3000"),
  publicApiUrl: required("PUBLIC_API_URL", "http://localhost:4000"),
  publicWebUrl: required("PUBLIC_WEB_URL", "http://localhost:3000"),
  isProduction: process.env.NODE_ENV === "production",
  databaseUrl: required(
    "DATABASE_URL",
    "postgresql://gmp:gmp@localhost:5432/god_member_panel?schema=public",
  ),
  redisUrl: required("REDIS_URL", "redis://127.0.0.1:6379"),
  botToken: cleanBotToken(required("BOT_TOKEN", "")),
  botUsername: required("BOT_USERNAME", ""),
  adminTelegramIds: (process.env.ADMIN_TELEGRAM_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  tgApiId: Number(process.env.TG_API_ID || 0),
  tgApiHash: (process.env.TG_API_HASH || "").trim(),
  proxyHost: process.env.PROXY_HOST || "127.0.0.1",
  proxyPort: Number(process.env.PROXY_PORT || 10808),
  proxyUsername: process.env.PROXY_USERNAME || "",
  proxyPassword: process.env.PROXY_PASSWORD || "",
};

export const DEFAULT_JWT_SECRET = "dev-secret-change-me";

/** Origins allowed to call the API from a browser: the panel URL (+ CORS_ORIGIN, comma separated). */
export function allowedOrigins() {
  const list = [config.publicWebUrl, ...config.corsOrigin.split(",")]
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (!config.isProduction) list.push("http://localhost:3000", "http://127.0.0.1:3000");
  return [...new Set(list)];
}
