import type { FastifyPluginAsync } from "fastify";
import { prisma, type Prisma } from "@gmp/db";
import { bulkImportAccountsSchema, importAccountSchema } from "@gmp/shared";
import { enqueueAccountHealth } from "../lib/queue";
import { healthCheckAccount } from "../lib/accounts";

const ACCOUNT_STATUSES = ["ACTIVE", "COOLING", "FLOOD_WAIT", "BANNED", "DEAD_SESSION", "DISABLED"];

type ImportItem = { phone?: string; sessionString: string; label?: string };

function normalizePhone(phone?: string) {
  if (!phone) return undefined;
  const digits = phone.replace(/[^\d]/g, "");
  return digits.length >= 5 ? `+${digits}` : undefined;
}

/** Insert accounts, skipping sessions that are already in the pool (or repeated in the input). */
async function importAccounts(items: ImportItem[]) {
  const unique = new Map<string, ImportItem>();
  for (const item of items) {
    const session = item.sessionString.trim();
    if (session.length < 10 || unique.has(session)) continue;
    unique.set(session, { ...item, sessionString: session, phone: normalizePhone(item.phone) });
  }
  const sessions = [...unique.keys()];
  const existing = new Set<string>();
  for (let i = 0; i < sessions.length; i += 500) {
    const rows = await prisma.account.findMany({
      where: { sessionString: { in: sessions.slice(i, i + 500) } },
      select: { sessionString: true },
    });
    rows.forEach((r) => existing.add(r.sessionString));
  }
  const fresh = [...unique.values()].filter((i) => !existing.has(i.sessionString));

  const ids: string[] = [];
  for (const item of fresh) {
    const account = await prisma.account.create({
      data: { phone: item.phone, sessionString: item.sessionString, label: item.label || null, status: "ACTIVE" },
      select: { id: true },
    });
    ids.push(account.id);
  }
  await enqueueAccountHealth(ids);
  return { imported: ids.length, duplicates: items.length - fresh.length, ids };
}

function parseImportText(text: string): ImportItem[] {
  const items: ImportItem[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // formats: session | phone|session | label|phone|session  (separators: | , ; tab)
    const parts = line.split(/\s*[|,;\t]\s*/).filter(Boolean);
    if (parts.length === 1) items.push({ sessionString: parts[0] });
    else if (parts.length === 2) items.push({ phone: parts[0], sessionString: parts[1] });
    else items.push({ label: parts[0], phone: parts[1], sessionString: parts.slice(2).join("") });
  }
  return items;
}

const accountRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async (req) => {
    const q = req.query as { status?: string; search?: string };
    const search = q.search?.trim();
    const where: Prisma.AccountWhereInput = {
      ...(q.status && ACCOUNT_STATUSES.includes(q.status) ? { status: q.status as never } : {}),
      ...(search
        ? {
            OR: [
              { phone: { contains: search } },
              { username: { contains: search.replace(/^@/, ""), mode: "insensitive" } },
              { label: { contains: search, mode: "insensitive" } },
              { telegramUserId: { contains: search } },
            ],
          }
        : {}),
    };

    const [accounts, stats] = await Promise.all([
      prisma.account.findMany({
        where,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          phone: true,
          label: true,
          telegramUserId: true,
          username: true,
          status: true,
          statusReason: true,
          floodWaitUntil: true,
          coolingUntil: true,
          invitesToday: true,
          invitesHour: true,
          invitesResetDay: true,
          invitesResetHour: true,
          lastUsedAt: true,
          lastHealthAt: true,
          successCount: true,
          failCount: true,
          createdAt: true,
        },
      }),
      prisma.account.groupBy({ by: ["status"], _count: true }),
    ]);

    // Counters are only reset when an account is used; show the effective values.
    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);

    return {
      accounts: accounts.map(({ invitesResetDay, invitesResetHour, ...a }) => ({
        ...a,
        invitesToday: !invitesResetDay || invitesResetDay < dayStart ? 0 : a.invitesToday,
        invitesHour: !invitesResetHour || invitesResetHour < hourStart ? 0 : a.invitesHour,
      })),
      stats: Object.fromEntries(stats.map((s) => [s.status, s._count])),
    };
  });

  app.post("/", async (req, reply) => {
    const parsed = importAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const res = await importAccounts([parsed.data]);
    if (!res.imported) return reply.code(409).send({ error: "This session is already in the pool" });
    return { account: { id: res.ids[0] }, ...res };
  });

  app.post("/import", async (req, reply) => {
    const parsed = bulkImportAccountsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return importAccounts(parsed.data.items);
  });

  app.post("/import-text", async (req, reply) => {
    const body = req.body as { text?: string };
    if (!body?.text?.trim()) return reply.code(400).send({ error: "text required" });
    const items = parseImportText(body.text);
    if (!items.length) return reply.code(400).send({ error: "No valid rows" });
    return importAccounts(items);
  });

  app.post("/:id/health", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await healthCheckAccount(id);
    if (!result.ok) return reply.code(422).send(result);
    return result;
  });

  /** Queue a background health check for every account (or one status) */
  app.post("/health-all", async (req) => {
    const body = (req.body || {}) as { status?: string };
    const accounts = await prisma.account.findMany({
      where: body.status && ACCOUNT_STATUSES.includes(body.status) ? { status: body.status as never } : { status: { not: "DISABLED" } },
      select: { id: true },
    });
    await enqueueAccountHealth(accounts.map((a) => a.id));
    return { queued: accounts.length };
  });

  /** Remove dead / banned sessions in one go */
  app.post("/cleanup", async () => {
    const res = await prisma.account.deleteMany({ where: { status: { in: ["DEAD_SESSION", "BANNED"] } } });
    return { deleted: res.count };
  });

  app.patch("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { label?: string | null; status?: string };
    const data: Prisma.AccountUpdateInput = {};
    if (body.label !== undefined) data.label = body.label?.trim().slice(0, 100) || null;
    if (body.status !== undefined) {
      // Only manual on/off; every other state is decided by the worker
      if (body.status === "DISABLED") {
        data.status = "DISABLED";
        data.statusReason = "Disabled by admin";
      } else if (body.status === "ACTIVE") {
        data.status = "ACTIVE";
        data.statusReason = null;
        data.floodWaitUntil = null;
        data.coolingUntil = null;
      } else {
        return reply.code(400).send({ error: "status must be ACTIVE or DISABLED" });
      }
    }
    const account = await prisma.account.update({
      where: { id },
      data,
      select: { id: true, phone: true, label: true, status: true, username: true },
    });
    if (body.status === "ACTIVE") await enqueueAccountHealth(id);
    return { account };
  });

  app.delete("/:id", async (req) => {
    const { id } = req.params as { id: string };
    await prisma.account.delete({ where: { id } });
    return { ok: true };
  });
};

export default accountRoutes;
