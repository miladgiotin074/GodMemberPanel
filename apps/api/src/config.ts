import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });
dotenv.config();

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") {
    if (fallback !== undefined) return fallback;
    return "";
  }
  return v;
}

export const config = {
  port: Number(process.env.API_PORT || 4000),
  host: process.env.API_HOST || "0.0.0.0",
  jwtSecret: required("JWT_SECRET", "dev-secret-change-me"),
  corsOrigin: required("CORS_ORIGIN", "http://localhost:3000"),
  publicApiUrl: required("PUBLIC_API_URL", "http://localhost:4000"),
  publicWebUrl: required("PUBLIC_WEB_URL", "http://localhost:3000"),
  databaseUrl: required("DATABASE_URL", "postgresql://gmp:gmp@localhost:5432/god_member_panel?schema=public"),
  redisUrl: required("REDIS_URL", "redis://127.0.0.1:6379"),
  botToken: required("BOT_TOKEN", ""),
  botUsername: required("BOT_USERNAME", ""),
  adminTelegramIds: (process.env.ADMIN_TELEGRAM_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  tgApiId: Number(process.env.TG_API_ID || 0),
  tgApiHash: process.env.TG_API_HASH || "",
  proxyHost: process.env.PROXY_HOST || "127.0.0.1",
  proxyPort: Number(process.env.PROXY_PORT || 10808),
  proxyUsername: process.env.PROXY_USERNAME || "",
  proxyPassword: process.env.PROXY_PASSWORD || "",
};
