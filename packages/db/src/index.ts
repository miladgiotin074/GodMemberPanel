import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/**
 * Bounded pool per process (API and worker each): without it Prisma opens
 * num_cpus*2+1 connections and a busy worker can starve the API, or many
 * parallel account turns wait forever for a connection.
 */
function withPoolParams(url: string | undefined) {
  if (!url) return undefined;
  const add: string[] = [];
  if (!/[?&]connection_limit=/.test(url)) add.push("connection_limit=30");
  if (!/[?&]pool_timeout=/.test(url)) add.push("pool_timeout=20");
  if (!add.length) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${add.join("&")}`;
}

const url = withPoolParams(process.env.DATABASE_URL);

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
    ...(url ? { datasources: { db: { url } } } : {}),
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export * from "@prisma/client";
export { prisma as db };
export * from "./sql";
export * from "./quota";
export * from "./orders";
export * from "./memory";
export * from "./collect";
