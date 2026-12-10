/**
 * One-time data migrations after an update, run by the worker before it starts
 * taking jobs. Each step is idempotent and recorded in Settings.dataVersion, so
 * it runs once per install. Steps work in batches and log what they did.
 */
import { NOW_UTC, prisma, targetKeySql } from "@gmp/db";
import { groupKeyOf, LOCK_KEYS, PACING_PRESETS } from "@gmp/shared";
import { sessionKeyOf } from "@gmp/shared/session";
import { redis } from "./lib/redis";
import { invalidateSettingsCache } from "./lib/settings";

type Step = { version: number; name: string; run: () => Promise<string> };

const steps: Step[] = [
  {
    version: 1,
    name: "split already-members out of the success counter",
    async run() {
      const n = await prisma.$executeRaw`
        UPDATE "Order" o
        SET "successCount" = c.s, "memberCount" = c.m, "failedCount" = c.f, "skippedCount" = c.sk, "totalTargets" = c.total
        FROM (
          SELECT "orderId",
            count(*)::int AS total,
            count(*) FILTER (WHERE "status" = 'SUCCESS')::int AS s,
            count(*) FILTER (WHERE "status" = 'ALREADY_MEMBER')::int AS m,
            count(*) FILTER (WHERE "status" IN ('PRIVACY', 'INVALID', 'FLOOD', 'FAILED'))::int AS f,
            count(*) FILTER (WHERE "status" = 'SKIPPED')::int AS sk
          FROM "OrderTarget" GROUP BY "orderId"
        ) c
        WHERE o."id" = c."orderId"`;
      return `${n} orders recounted`;
    },
  },
  {
    version: 2,
    name: "store the last result on each target",
    async run() {
      const n = await prisma.$executeRaw`
        UPDATE "OrderTarget" t
        SET "lastCode" = r."errorCode", "lastMessage" = r."errorMessage", "lastAccountId" = r."accountId", "doneAt" = r."createdAt"
        FROM (
          SELECT DISTINCT ON ("targetId") "targetId", "errorCode", "errorMessage", "accountId", "createdAt"
          FROM "InviteResult"
          ORDER BY "targetId", "createdAt" DESC
        ) r
        WHERE t."id" = r."targetId" AND t."doneAt" IS NULL AND t."status" NOT IN ('PENDING', 'CLAIMED')`;
      return `${n} targets`;
    },
  },
  {
    version: 3,
    name: "group identity of existing orders",
    async run() {
      let n = 0;
      let cursor: string | undefined;
      for (;;) {
        const rows = await prisma.order.findMany({
          where: { groupKey: null },
          select: { id: true, groupLink: true },
          orderBy: { id: "asc" },
          take: 500,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        for (const r of rows) {
          const key = groupKeyOf(r.groupLink);
          if (key) {
            await prisma.order.update({ where: { id: r.id }, data: { groupKey: key } });
            n++;
          }
        }
        if (rows.length < 500) break;
        cursor = rows[rows.length - 1].id;
      }
      // Older versions stored the Telegram id only; those groups were supergroups in practice
      const refs = await prisma.$executeRaw`
        UPDATE "Order" SET "groupRef" = 'channel:' || "groupId" WHERE "groupRef" IS NULL AND "groupId" IS NOT NULL`;
      return `${n} link keys, ${refs} group refs`;
    },
  },
  {
    version: 4,
    name: "session keys and duplicate sessions",
    async run() {
      let n = 0;
      let cursor: string | undefined;
      for (;;) {
        const rows = await prisma.account.findMany({
          where: { sessionKey: null },
          select: { id: true, sessionString: true },
          orderBy: { id: "asc" },
          take: 500,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        for (const r of rows) {
          await prisma.account.update({ where: { id: r.id }, data: { sessionKey: sessionKeyOf(r.sessionString) } });
          n++;
        }
        if (rows.length < 500) break;
        cursor = rows[rows.length - 1].id;
      }

      // The same session twice = the same Telegram login used by two rows (AUTH_KEY_DUPLICATED risk)
      const dups = await prisma.$queryRaw<Array<{ sessionKey: string }>>`
        SELECT "sessionKey" FROM "Account" WHERE "deletedAt" IS NULL AND "sessionKey" IS NOT NULL
        GROUP BY "sessionKey" HAVING count(*) > 1`;
      let removed = 0;
      for (const d of dups) {
        const rows = await prisma.account.findMany({
          where: { sessionKey: d.sessionKey, deletedAt: null },
          orderBy: { createdAt: "asc" },
          select: { id: true, status: true },
        });
        const usable = (s: string) => ["ACTIVE", "COOLING", "FLOOD_WAIT"].includes(s);
        const keep = rows.find((r) => usable(r.status)) ?? rows[0];
        for (const r of rows) {
          if (r.id === keep.id) continue;
          // Keep the rate-limit history on the row that stays: it is the same Telegram account
          await prisma.accountActivity.updateMany({ where: { accountId: r.id }, data: { accountId: keep.id } });
          await prisma.account.update({
            where: { id: r.id },
            data: { status: "DISABLED", statusReason: "DUPLICATE_SESSION: سشن تکراری", deletedAt: new Date() },
          });
          removed++;
        }
      }
      return `${n} keys, ${removed} duplicates disabled`;
    },
  },
  {
    version: 5,
    name: "seed the target memory from past results",
    async run() {
      const key = targetKeySql("t");
      const groups = await prisma.$executeRaw`
        INSERT INTO "GroupMemory" ("groupRef", "key", "tgUserId", "result", "orderId", "updatedAt")
        SELECT DISTINCT ON (x."groupRef", x."key") x."groupRef", x."key", x."tgUserId", x."result", x."orderId", x."at"
        FROM (
          SELECT o."groupRef", ${key} AS "key", t."tgUserId",
                 CASE WHEN t."status" = 'SUCCESS' THEN 'ADDED' ELSE 'MEMBER' END AS "result",
                 o."id" AS "orderId", COALESCE(t."doneAt", o."updatedAt") AS "at"
          FROM "OrderTarget" t JOIN "Order" o ON o."id" = t."orderId"
          WHERE o."groupRef" IS NOT NULL AND t."status" IN ('SUCCESS', 'ALREADY_MEMBER')
        ) x
        ORDER BY x."groupRef", x."key", x."at" DESC
        ON CONFLICT DO NOTHING`;
      const targets = await prisma.$executeRaw`
        INSERT INTO "TargetMemory" ("key", "tgUserId", "result", "code", "hits", "updatedAt")
        SELECT DISTINCT ON (x."key") x."key", x."tgUserId", x."result", x."code", 1, x."at"
        FROM (
          SELECT ${key} AS "key", t."tgUserId",
                 CASE WHEN t."status" = 'PRIVACY' THEN 'PRIVACY' ELSE 'INVALID' END AS "result",
                 t."lastCode" AS "code", COALESCE(t."doneAt", ${NOW_UTC}) AS "at"
          FROM "OrderTarget" t
          WHERE t."status" = 'PRIVACY'
             OR (t."status" = 'INVALID' AND t."lastCode" IN ('USERNAME_NOT_OCCUPIED', 'USERNAME_INVALID', 'USER_DELETED',
                 'INPUT_USER_DEACTIVATED', 'USER_BOT', 'NOT_A_USER', 'PHONE_NOT_ON_TELEGRAM', 'USERNAME_NOT_FOUND'))
        ) x
        WHERE x."at" > ${NOW_UTC} - interval '60 days'
        ORDER BY x."key", x."at" DESC
        ON CONFLICT DO NOTHING`;
      return `${groups} group memories, ${targets} target memories`;
    },
  },
  {
    version: 6,
    name: "switch pacing to the balanced preset (once)",
    async run() {
      await prisma.settings.updateMany({ where: { id: 1 }, data: { ...PACING_PRESETS.balanced } });
      await invalidateSettingsCache();
      await redis.del(LOCK_KEYS.settings).catch(() => undefined);
      return "balanced preset applied";
    },
  },
];

export const DATA_VERSION = steps[steps.length - 1].version;

export async function runDataMigrations() {
  const settings = await prisma.settings.findUnique({ where: { id: 1 }, select: { dataVersion: true } });
  if (!settings) return; // the API creates the row on its first start; the next boot migrates
  const todo = steps.filter((s) => s.version > settings.dataVersion);
  if (!todo.length) return;

  const lock = await redis.set(LOCK_KEYS.migrationLock, String(process.pid), "EX", 3600, "NX");
  if (!lock) {
    console.warn("[worker] another process is running the data migrations — skipping");
    return;
  }
  try {
    for (const step of todo) {
      const started = Date.now();
      console.log(`[worker] migration ${step.version}: ${step.name}…`);
      const result = await step.run();
      await prisma.settings.update({ where: { id: 1 }, data: { dataVersion: step.version } });
      console.log(`[worker] migration ${step.version} done in ${Math.round((Date.now() - started) / 1000)}s — ${result}`);
    }
  } finally {
    await redis.del(LOCK_KEYS.migrationLock).catch(() => undefined);
  }
}
