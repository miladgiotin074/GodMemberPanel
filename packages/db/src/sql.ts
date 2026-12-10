import { Prisma } from "@prisma/client";

/**
 * Prisma stores DateTime as UTC wall time in "timestamp without time zone".
 * now() is timestamptz and would be shifted by the session time zone when
 * compared or stored, so raw SQL always uses this UTC timestamp instead.
 */
export const NOW_UTC = Prisma.raw(`(now() AT TIME ZONE 'UTC')`);

/** SQL expression of the memory key of an OrderTarget row aliased `alias` (same as targetKey()). */
export function targetKeySql(alias: string) {
  return Prisma.raw(
    `(CASE WHEN ${alias}."kind" = 'USERNAME' THEN 'u:' || lower(${alias}."value") ELSE 'p:' || ltrim(${alias}."value", '+') END)`,
  );
}

/** Prisma error codes that mean "the database is unreachable / overloaded right now". */
export const TRANSIENT_DB_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2034"]);

export function isTransientDbError(err: unknown) {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (typeof e.code === "string" && TRANSIENT_DB_CODES.has(e.code)) return true;
  const name = typeof e.name === "string" ? e.name : "";
  if (name === "PrismaClientInitializationError" || name === "PrismaClientRustPanicError") return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return /Can't reach database server|Connection terminated|connection pool|ECONNREFUSED|ECONNRESET|server closed the connection/i.test(msg);
}
