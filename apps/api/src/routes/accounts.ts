import type { FastifyPluginAsync } from "fastify";
import { getUsage, prisma, type Prisma } from "@gmp/db";
import type { z } from "zod";
import { bulkImportAccountsSchema, importAccountSchema } from "@gmp/shared";
import { canonicalSession, parseSessionString, SessionFormatError, type ParsedSession } from "@gmp/shared/session";
import { enqueueAccountHealth } from "../lib/queue";
import { healthCheckAccount } from "../lib/accounts";
import { getSettings } from "../lib/settings";

const ACCOUNT_STATUSES = ["ACTIVE", "COOLING", "FLOOD_WAIT", "BANNED", "DEAD_SESSION", "DISABLED"];

type ImportItem = z.infer<typeof importAccountSchema>;
type ImportError = { line: number; reason: string };

function normalizePhone(phone?: string) {
  if (!phone) return undefined;
  const digits = phone.replace(/[^\d]/g, "");
  return digits.length >= 5 ? `+${digits}` : undefined;
}

/** Canonical form of every stored session, for duplicate detection across formats */
async function storedSessionKeys() {
  const keys = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.account.findMany({
      select: { id: true, sessionString: true },
      orderBy: { id: "asc" },
      take: 2000,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    for (const r of rows) keys.add(canonicalSession(r.sessionString) ?? r.sessionString);
    if (rows.length < 2000) break;
    cursor = rows[rows.length - 1].id;
  }
  return keys;
}

/**
 * Validate + normalise sessions (GramJS, Telethon and Pyrogram strings are
 * accepted and stored in one canonical format), skip duplicates of the input
 * and of the pool, insert, and queue a health check for each new account.
 */
async function importAccounts(items: ImportItem[], lineNumbers?: number[]) {
  const errors: ImportError[] = [];
  const unique = new Map<string, ImportItem & { dcId: number; telegramUserId?: string }>();
  let duplicates = 0;

  items.forEach((item, i) => {
    const line = lineNumbers?.[i] ?? i + 1;
    let parsed: ParsedSession;
    try {
      parsed = parseSessionString(item.sessionString);
    } catch (err) {
      errors.push({ line, reason: err instanceof SessionFormatError ? (err as Error).message : "Invalid session string" });
      return;
    }
    if (unique.has(parsed.session)) {
      duplicates++;
      return;
    }
    unique.set(parsed.session, {
      ...item,
      sessionString: parsed.session,
      phone: normalizePhone(item.phone),
      dcId: parsed.dcId,
      apiId: item.apiId ?? parsed.apiId,
      telegramUserId: parsed.userId,
    });
  });

  const existing = unique.size ? await storedSessionKeys() : new Set<string>();
  const fresh = [...unique.values()].filter((i) => {
    if (!existing.has(i.sessionString)) return true;
    duplicates++;
    return false;
  });

  const ids: string[] = [];
  for (const item of fresh) {
    const account = await prisma.account.create({
      data: {
        phone: item.phone,
        sessionString: item.sessionString,
        label: item.label || null,
        status: "ACTIVE",
        dcId: item.dcId,
        telegramUserId: item.telegramUserId,
        // api_id without its api_hash is useless — the panel-wide pair is used then
        apiId: item.apiId && item.apiHash ? item.apiId : null,
        apiHash: item.apiId && item.apiHash ? item.apiHash : null,
        deviceModel: item.deviceModel || null,
        systemVersion: item.systemVersion || null,
        appVersion: item.appVersion || null,
        langCode: item.langCode || null,
        systemLangCode: item.systemLangCode || null,
      },
      select: { id: true },
    });
    ids.push(account.id);
  }
  await enqueueAccountHealth(ids);
  return { imported: ids.length, duplicates, invalid: errors.length, errors: errors.slice(0, 20), ids };
}

/** Field names used by common session JSON files (Telethon/TData converters, sellers…) */
function fromJson(obj: Record<string, unknown>): Partial<ImportItem> {
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = obj[k];
      if (v != null && v !== "") return String(v);
    }
    return undefined;
  };
  const num = pick("app_id", "api_id", "apiId", "appId");
  return {
    sessionString: pick("session", "session_string", "string_session", "sessionString", "stringSession"),
    phone: pick("phone", "phone_number", "phoneNumber"),
    label: pick("label", "name", "first_name"),
    apiId: num && /^\d+$/.test(num) ? Number(num) : undefined,
    apiHash: pick("app_hash", "api_hash", "apiHash", "appHash"),
    deviceModel: pick("device", "device_model", "deviceModel"),
    systemVersion: pick("sdk", "system_version", "systemVersion"),
    appVersion: pick("app_version", "appVersion"),
    langCode: pick("lang_pack", "lang_code", "langCode"),
    systemLangCode: pick("system_lang_pack", "system_lang_code", "systemLangCode"),
  };
}

/** Lines: session | phone|session | label|phone|session | one JSON object per line | a JSON array */
function parseImportText(text: string): { items: ImportItem[]; lines: number[]; errors: ImportError[] } {
  const items: ImportItem[] = [];
  const lines: number[] = [];
  const errors: ImportError[] = [];

  const push = (raw: Partial<ImportItem>, line: number) => {
    const parsed = importAccountSchema.safeParse(raw);
    if (parsed.success) {
      items.push(parsed.data);
      lines.push(line);
    } else {
      errors.push({ line, reason: parsed.error.issues[0]?.message || "Invalid row" });
    }
  };

  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as unknown[];
      arr.forEach((o, i) => push(typeof o === "string" ? { sessionString: o } : fromJson((o || {}) as Record<string, unknown>), i + 1));
      return { items, lines, errors };
    } catch {
      /* fall through to line mode */
    }
  }

  text.split(/\r?\n/).forEach((rawLine, i) => {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) return;
    if (line.startsWith("{")) {
      try {
        push(fromJson(JSON.parse(line) as Record<string, unknown>), i + 1);
      } catch {
        errors.push({ line: i + 1, reason: "Invalid JSON" });
      }
      return;
    }
    const parts = line.split(/\s*[|,;\t]\s*/).filter(Boolean);
    if (parts.length === 1) push({ sessionString: parts[0] }, i + 1);
    else if (parts.length === 2) push({ phone: parts[0], sessionString: parts[1] }, i + 1);
    else push({ label: parts[0], phone: parts[1], sessionString: parts.slice(2).join("") }, i + 1);
  });
  return { items, lines, errors };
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

    const settings = await getSettings();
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
          lastUsedAt: true,
          lastHealthAt: true,
          successCount: true,
          failCount: true,
          createdAt: true,
        },
      }),
      prisma.account.groupBy({ by: ["status"], _count: true }),
    ]);

    // Rolling usage against the limits (same numbers the worker enforces)
    const usage = await getUsage(prisma, accounts.map((a) => a.id));

    return {
      accounts: accounts.map((a) => {
        const u = usage.get(a.id)!;
        return {
          ...a,
          usage: u,
          // kept for older panel builds
          invitesToday: u.invites24h,
          invitesHour: u.invites1h,
        };
      }),
      limits: {
        invitesPerHour: settings.maxInvitesPerAccountPerHour,
        invitesPer24h: settings.maxInvitesPerAccountPerDay,
        addsPer24h: settings.maxAddsPerAccount24h,
        joinsPer24h: settings.maxJoinsPerAccount24h,
      },
      stats: Object.fromEntries(stats.map((s) => [s.status, s._count])),
    };
  });

  app.post("/", async (req, reply) => {
    const parsed = importAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const res = await importAccounts([parsed.data]);
    if (res.invalid) return reply.code(400).send({ error: res.errors[0]?.reason || "Invalid session string" });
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
    const parsed = parseImportText(body.text);
    if (!parsed.items.length) {
      return reply.code(400).send({ error: parsed.errors[0] ? `No valid rows (line ${parsed.errors[0].line}: ${parsed.errors[0].reason})` : "No valid rows" });
    }
    const res = await importAccounts(parsed.items, parsed.lines);
    const errors = [...parsed.errors, ...res.errors].sort((a, b) => a.line - b.line);
    return { ...res, invalid: errors.length, errors: errors.slice(0, 20) };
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
