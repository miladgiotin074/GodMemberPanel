import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

function loadEnv() {
  const candidates = [
    path.resolve(__dirname, "../../../.env"),
    path.resolve(__dirname, "../../.env"),
    path.resolve(process.cwd(), "../../.env"),
    path.resolve(process.cwd(), ".env"),
    "/opt/god-member-panel/.env",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p, override: true });
      return p;
    }
  }
  dotenv.config();
  return null;
}

loadEnv();

export const config = {
  redisUrl: process.env.REDIS_URL || "redis://127.0.0.1:6379",
  /** Orders processed in parallel until the panel setting (orderConcurrency) is read */
  concurrency: Math.max(1, Number(process.env.WORKER_CONCURRENCY || 20)),
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgresql://gmp:gmp@localhost:5432/god_member_panel?schema=public",
};
