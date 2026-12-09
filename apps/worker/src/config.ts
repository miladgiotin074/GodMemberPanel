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
  /** Orders processed in parallel by this worker */
  concurrency: Math.max(1, Number(process.env.WORKER_CONCURRENCY || 5)),
  /** Accounts working in parallel on a single order */
  accountsPerOrder: Math.max(1, Number(process.env.ORDER_PARALLEL_ACCOUNTS || 5)),
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgresql://gmp:gmp@localhost:5432/god_member_panel?schema=public",
};
