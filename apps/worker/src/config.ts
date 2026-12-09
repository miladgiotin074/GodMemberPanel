import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });
dotenv.config();

export const config = {
  redisUrl: process.env.REDIS_URL || "redis://127.0.0.1:6379",
  concurrency: Number(process.env.WORKER_CONCURRENCY || 5),
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgresql://gmp:gmp@localhost:5432/god_member_panel?schema=public",
};
