import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { availabilityOf, prisma, usageOf, type Prisma, type PoolRow } from "@gmp/db";
import type { z } from "zod";
import {
  bulkAccountsSchema,
  bulkImportAccountsSchema,
  importAccountSchema,
  LIVE_ORDER_STATUSES,
  LOCK_KEYS,
  MAX_IMPORT_ROWS,
  toEnDigits,
} from "@gmp/shared";
import { parseSessionString, SessionFormatError, sessionKeyOf, type ParsedSession } from "@gmp/shared/session";
import { enqueueAccountHealth } from "../lib/queue";
import { healthCheckAccount, lockedAccounts, poolSnapshot } from "../lib/accounts";
import { getSettings } from "../lib/settings";
import { redis } from "../lib/redis";
import { fail, validationFail } from "../lib/errors";
import { audit } from "../lib/audit";
import { rateLimit } from "../lib/rate-limit";

const ACCOUNT_STATUSES = ["ACTIVE", "COOLING", "FLOOD_WAIT", "BANNED", "DEAD_SESSION", "DISABLED"];
const FILTERS = ["ready", "limit", "resting", "dead", "disabled", "never_checked", "idle", "in_order", "busy", "foreign", "no_phone"] as const;

const phoneDigits = (phone: string | null | undefined) => (phone ?? "").replace(/\D/g, "");
const SORTS = ["created", "last_used", "success_rate", "adds24h", "invites24h", "status"] as const;
/** Imports bigger than this run in the background with progress */
const SYNC_IMPORT_ROWS = 2_000;

type ImportItem = z.infer<typeof importAccountSchema>;
type ImportError = { line: number; reason: string };
type ImportResult = { imported: number; restored: number; duplicates: number; invalid: number; errors: ImportError[]; ids: string[] };

function normalizePhone(phone?: string) {
  if (!phone) return undefined;
  const digits = phone.replace(/[^\d]/g, "");
  return digits.length >= 5 ? `+${digits}` : undefined;
}

async function withImportLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const token = randomBytes(8).toString("hex");
  const ok = await redis.set(LOCK_KEYS.importLock, token, "EX", 1800, "NX");
  if (!ok) return null;
  try {
    return await fn();
  } finally {
    const cur = await redis.get(LOCK_KEYS.importLock).catch(() => null);
    if (cur === token) await redis.del(LOCK_KEYS.importLock).catch(() => undefined);
  }
}

/**
 * Validate + normalise sessions (GramJS, Telethon and Pyrogram strings are
 * accepted and stored in one canonical format), skip duplicates of the input
 * and of the pool (by sessionKey — one indexed lookup), restore soft-deleted
 * rows with the same session (they keep their rate-limit history), insert in
 * batches and queue a health check for each new account.
 */
async function importAccounts(items: ImportItem[], lineNumbers?: number[], onProgress?: (done: number) => Promise<void>): Promise<ImportResult> {
  const errors: ImportError[] = [];
  const unique = new Map<string, ImportItem & { key: string; dcId: number; telegramUserId?: string }>();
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
    const key = sessionKeyOf(parsed.session);
    if (unique.has(key)) {
      duplicates++;
      return;
    }
    unique.set(key, {
      ...item,
      key,
      sessionString: parsed.session,
      phone: normalizePhone(item.phone),
      dcId: parsed.dcId,
      apiId: item.apiId ?? parsed.apiId,
      telegramUserId: parsed.userId,
    });
  });

  const keys = [...unique.keys()];
  const existing = new Map<string, { id: string; deletedAt: Date | null }>();
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await prisma.account.findMany({
      where: { sessionKey: { in: keys.slice(i, i + 1000) } },
      select: { id: true, sessionKey: true, deletedAt: true },
      orderBy: { createdAt: "asc" },
    });
    for (const r of rows) {
      const prev = existing.get(r.sessionKey!);
      // Prefer the row that is not deleted
      if (!prev || (prev.deletedAt && !r.deletedAt)) existing.set(r.sessionKey!, { id: r.id, deletedAt: r.deletedAt });
    }
  }

  const ids: string[] = [];
  const restoreIds: string[] = [];
  const fresh: Array<ImportItem & { key: string; dcId: number; telegramUserId?: string }> = [];
  for (const item of unique.values()) {
    const ex = existing.get(item.key);
    if (!ex) fresh.push(item);
    else if (ex.deletedAt) restoreIds.push(ex.id);
    else duplicates++;
  }

  if (restoreIds.length) {
    await prisma.account.updateMany({
      where: { id: { in: restoreIds } },
      data: { deletedAt: null, status: "ACTIVE", statusReason: null },
    });
    ids.push(...restoreIds);
  }

  let done = 0;
  for (let i = 0; i < fresh.length; i += 500) {
    const batch = fresh.slice(i, i + 500);
    const created = await prisma.account.createManyAndReturn({
      data: batch.map((item) => ({
        phone: item.phone,
        sessionString: item.sessionString,
        sessionKey: item.key,
        label: item.label || null,
        status: "ACTIVE" as const,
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
      })),
      select: { id: true },
    });
    ids.push(...created.map((c) => c.id));
    done += batch.length;
    await onProgress?.(done);
  }
  await enqueueAccountHealth(ids);
  return {
    imported: ids.length - restoreIds.length,
    restored: restoreIds.length,
    duplicates,
    invalid: errors.length,
    errors: errors.slice(0, 200),
    ids,
  };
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

/** Accounts attached (not skipped) to a live order. */
async function accountsInLiveOrders(ids?: string[]) {
  const rows = await prisma.orderAccount.findMany({
    where: { skipped: false, order: { status: { in: LIVE_ORDER_STATUSES as never } }, ...(ids ? { accountId: { in: ids } } : {}) },
    select: { accountId: true },
    distinct: ["accountId"],
  });
  return new Set(rows.map((r) => r.accountId));
}

/** Soft delete: hidden at once, purged after a few days (rate-limit history survives a re-import). */
async function softDelete(ids: string[]) {
  if (!ids.length) return { deleted: 0, skipped: [] as Array<{ id: string; code: string }> };
  const [busy, inOrder] = await Promise.all([lockedAccounts(ids), accountsInLiveOrders(ids)]);
  const skipped: Array<{ id: string; code: string }> = [];
  const ok: string[] = [];
  for (const id of ids) {
    if (busy.has(id)) skipped.push({ id, code: "ACCOUNT_BUSY" });
    else if (inOrder.has(id)) skipped.push({ id, code: "ACCOUNT_IN_ORDER" });
    else ok.push(id);
  }
  if (ok.length) {
    await prisma.account.updateMany({
      where: { id: { in: ok }, deletedAt: null },
      data: { deletedAt: new Date(), status: "DISABLED", statusReason: "Deleted by admin" },
    });
  }
  return { deleted: ok.length, skipped };
}

function importProgressKey(id: string) {
  return `gmp:import:${id}`;
}

const accountRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  /** Server-paged list with filters / sort computed from the pool snapshot. */
  app.get("/", async (req) => {
    const q = req.query as {
      status?: string;
      search?: string;
      filter?: string;
      idleDays?: string;
      sort?: string;
      dir?: string;
      cursor?: string;
      limit?: string;
    };
    const take = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const offset = Math.max(Number(q.cursor) || 0, 0);
    const search = q.search?.trim();
    const where: Prisma.AccountWhereInput = {
      deletedAt: null,
      ...(q.status && ACCOUNT_STATUSES.includes(q.status) ? { status: q.status as never } : {}),
      ...(search
        ? {
            OR: [
              { phone: { contains: search.replace(/\s/g, "") } },
              { username: { contains: search.replace(/^@/, ""), mode: "insensitive" } },
              { label: { contains: search, mode: "insensitive" } },
              { telegramUserId: { contains: search } },
            ],
          }
        : {}),
    };

    const settings = await getSettings();
    const now = new Date();
    const [base, snapshot, statusStats] = await Promise.all([
      prisma.account.findMany({
        where,
        select: { id: true, phone: true, createdAt: true, successCount: true, failCount: true, lastHealthAt: true, lastUsedAt: true, status: true },
      }),
      poolSnapshot(),
      prisma.account.groupBy({ by: ["status"], where: { deletedAt: null }, _count: true }),
    ]);
    const snap = new Map<string, PoolRow>(snapshot.map((r) => [r.id, r]));
    const filter = FILTERS.includes(q.filter as (typeof FILTERS)[number]) ? (q.filter as (typeof FILTERS)[number]) : null;
    const inOrder = filter === "in_order" ? await accountsInLiveOrders() : null;
    const busy = filter === "busy" ? await lockedAccounts(base.map((b) => b.id)) : null;
    const idleBefore = now.getTime() - Math.max(1, Number(q.idleDays) || 7) * 86_400_000;

    const avail = (id: string) => {
      const r = snap.get(id);
      return r ? availabilityOf(r, settings, now) : null;
    };
    let list = base.filter((a) => {
      if (!filter) return true;
      const st = avail(a.id)?.state;
      switch (filter) {
        case "ready":
          return st === "ready";
        case "limit":
          return st === "limit";
        case "resting":
          return st === "resting";
        case "dead":
          return st === "dead";
        case "disabled":
          return st === "disabled";
        case "never_checked":
          return !a.lastHealthAt;
        case "idle":
          return !a.lastUsedAt || a.lastUsedAt.getTime() < idleBefore;
        case "in_order":
          return inOrder!.has(a.id);
        case "busy":
          return busy!.has(a.id);
        case "foreign":
          return Boolean(phoneDigits(a.phone)) && !phoneDigits(a.phone).startsWith(settings.defaultCountryCode || "98");
        case "no_phone":
          return !phoneDigits(a.phone);
      }
      return true;
    });

    const sort = SORTS.includes(q.sort as (typeof SORTS)[number]) ? (q.sort as (typeof SORTS)[number]) : "created";
    const dir = q.dir === "asc" ? 1 : -1;
    const rate = (a: (typeof base)[number]) => (a.successCount + a.failCount ? a.successCount / (a.successCount + a.failCount) : -1);
    list = list.sort((a, b) => {
      let d = 0;
      if (sort === "created") d = a.createdAt.getTime() - b.createdAt.getTime();
      else if (sort === "last_used") d = (a.lastUsedAt?.getTime() ?? 0) - (b.lastUsedAt?.getTime() ?? 0);
      else if (sort === "success_rate") d = rate(a) - rate(b);
      else if (sort === "adds24h") d = (snap.get(a.id)?.adds24h ?? 0) - (snap.get(b.id)?.adds24h ?? 0);
      else if (sort === "invites24h") d = (snap.get(a.id)?.inv24h ?? 0) - (snap.get(b.id)?.inv24h ?? 0);
      else if (sort === "status") d = a.status.localeCompare(b.status);
      return d * dir || (a.id < b.id ? -1 : 1);
    });

    const pageIds = list.slice(offset, offset + take).map((a) => a.id);
    const [details, locked] = await Promise.all([
      prisma.account.findMany({
        where: { id: { in: pageIds } },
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
          contactsBlockedUntil: true,
          lastUsedAt: true,
          lastHealthAt: true,
          successCount: true,
          failCount: true,
          createdAt: true,
        },
      }),
      lockedAccounts(pageIds),
    ]);
    const byId = new Map(details.map((d) => [d.id, d]));

    const availability = { ready: 0, limit: 0, resting: 0, dead: 0, disabled: 0 };
    for (const r of snapshot) availability[availabilityOf(r, settings, now).state]++;

    return {
      accounts: pageIds
        .map((id) => byId.get(id))
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
        .map((a) => {
          const r = snap.get(a.id);
          const u = r ? usageOf(r) : { invites1h: 0, invites24h: 0, adds24h: 0, joins24h: 0, contacts24h: 0 };
          const av = avail(a.id);
          return {
            ...a,
            usage: u,
            availability: av?.state ?? "ready",
            freesAt: av && (av.state === "limit" || av.state === "resting") ? av.freesAt : null,
            busy: locked.has(a.id),
            // kept for older panel builds
            invitesToday: u.invites24h,
            invitesHour: u.invites1h,
          };
        }),
      total: list.length,
      nextCursor: offset + take < list.length ? String(offset + take) : null,
      limits: {
        invitesPerHour: settings.maxInvitesPerAccountPerHour,
        invitesPer24h: settings.maxInvitesPerAccountPerDay,
        addsPer24h: settings.maxAddsPerAccount24h,
        joinsPer24h: settings.maxJoinsPerAccount24h,
        contactsPer24h: settings.maxContactImportsPerAccount24h,
      },
      stats: Object.fromEntries(statusStats.map((s) => [s.status, s._count])),
      availability,
    };
  });

  /** One account with its usage, recent results and current orders (live sheet). */
  app.get("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const account = await prisma.account.findFirst({
      where: { id, deletedAt: null },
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
        contactsBlockedUntil: true,
        lastUsedAt: true,
        lastHealthAt: true,
        successCount: true,
        failCount: true,
        dcId: true,
        createdAt: true,
      },
    });
    if (!account) return fail(reply, 404, "NOT_FOUND");
    const settings = await getSettings();
    const [snapshot, recent, orders, locked] = await Promise.all([
      poolSnapshot(),
      prisma.inviteResult.findMany({
        where: { accountId: id },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { status: true, errorCode: true, createdAt: true, orderId: true, target: { select: { value: true, kind: true } } },
      }),
      prisma.orderAccount.findMany({
        where: { accountId: id, order: { status: { in: LIVE_ORDER_STATUSES as never } } },
        select: {
          orderId: true,
          inviteCount: true,
          addCount: true,
          joinedAt: true,
          leftAt: true,
          skipReason: true,
          order: { select: { title: true, groupTitle: true, status: true } },
        },
      }),
      lockedAccounts([id]),
    ]);
    const row = snapshot.find((r) => r.id === id);
    const av = row ? availabilityOf(row, settings, new Date()) : null;
    return {
      account: {
        ...account,
        usage: row ? usageOf(row) : null,
        availability: av?.state ?? null,
        freesAt: av && (av.state === "limit" || av.state === "resting") ? av.freesAt : null,
        busy: locked.has(id),
      },
      recent,
      orders,
      limits: {
        invitesPerHour: settings.maxInvitesPerAccountPerHour,
        invitesPer24h: settings.maxInvitesPerAccountPerDay,
        addsPer24h: settings.maxAddsPerAccount24h,
        joinsPer24h: settings.maxJoinsPerAccount24h,
        contactsPer24h: settings.maxContactImportsPerAccount24h,
      },
    };
  });

  const importLimit = rateLimit("import", 20, 60);

  const runImport = async (req: FastifyRequest, items: ImportItem[], lines: number[] | undefined, parseErrors: ImportError[]) => {
    if (items.length > SYNC_IMPORT_ROWS) {
      // Big import: run in the background, the panel polls the progress
      const jobId = randomBytes(8).toString("hex");
      const key = importProgressKey(jobId);
      await redis.set(key, JSON.stringify({ state: "running", total: items.length, done: 0 }), "EX", 3600);
      void (async () => {
        const res = await withImportLock(() =>
          importAccounts(items, lines, (done) => redis.set(key, JSON.stringify({ state: "running", total: items.length, done }), "EX", 3600).then(() => undefined)),
        ).catch((err) => {
          req.log.error(err);
          return undefined;
        });
        const errors = [...parseErrors, ...(res?.errors ?? [])].sort((a, b) => a.line - b.line).slice(0, 200);
        const value =
          res === null
            ? { state: "failed", code: "IMPORT_BUSY" }
            : res === undefined
              ? { state: "failed", code: "INTERNAL" }
              : { state: "done", total: items.length, done: items.length, ...res, ids: undefined, invalid: errors.length, errors };
        await redis.set(key, JSON.stringify(value), "EX", 3600);
        if (res) await audit(req, "account.import", { type: "account" }, { imported: res.imported, restored: res.restored, duplicates: res.duplicates });
      })();
      return { status: 202 as const, body: { jobId, total: items.length } };
    }
    const res = await withImportLock(() => importAccounts(items, lines));
    if (!res) return { status: 409 as const, body: null };
    const errors = [...parseErrors, ...res.errors].sort((a, b) => a.line - b.line).slice(0, 200);
    await audit(req, "account.import", { type: "account" }, { imported: res.imported, restored: res.restored, duplicates: res.duplicates });
    return { status: 200 as const, body: { ...res, invalid: errors.length, errors } };
  };

  app.post("/", { preHandler: importLimit }, async (req, reply) => {
    const parsed = importAccountSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const res = await runImport(req, [parsed.data], undefined, []);
    if (res.status === 409 || !res.body) return fail(reply, 409, "IMPORT_BUSY");
    const body = res.body as ImportResult;
    if (body.invalid) return fail(reply, 400, "SESSION_INVALID", { errors: body.errors }, body.errors[0]?.reason);
    if (!body.imported && !body.restored) return fail(reply, 409, "SESSION_DUPLICATE");
    return { account: { id: body.ids[0] }, ...body };
  });

  app.post("/import", { preHandler: importLimit }, async (req, reply) => {
    const parsed = bulkImportAccountsSchema.safeParse(req.body);
    if (!parsed.success) {
      const tooMany = parsed.error.issues.some((i) => i.code === "too_big");
      return tooMany ? fail(reply, 400, "TOO_MANY_ROWS", { max: MAX_IMPORT_ROWS }) : validationFail(reply, parsed.error);
    }
    const res = await runImport(req, parsed.data.items, undefined, []);
    if (res.status === 409) return fail(reply, 409, "IMPORT_BUSY");
    return reply.code(res.status).send(res.body);
  });

  app.post("/import-text", { preHandler: importLimit }, async (req, reply) => {
    const body = req.body as { text?: string };
    if (!body?.text?.trim()) return fail(reply, 400, "VALIDATION");
    const parsed = parseImportText(body.text);
    if (parsed.items.length > MAX_IMPORT_ROWS) return fail(reply, 400, "TOO_MANY_ROWS", { max: MAX_IMPORT_ROWS });
    if (!parsed.items.length) {
      return fail(reply, 400, "SESSION_INVALID", { errors: parsed.errors.slice(0, 200) }, parsed.errors[0] ? `line ${parsed.errors[0].line}: ${parsed.errors[0].reason}` : undefined);
    }
    const res = await runImport(req, parsed.items, parsed.lines, parsed.errors);
    if (res.status === 409) return fail(reply, 409, "IMPORT_BUSY");
    return reply.code(res.status).send(res.body);
  });

  app.get("/import/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    const raw = await redis.get(importProgressKey(jobId));
    if (!raw) return fail(reply, 404, "NOT_FOUND");
    return JSON.parse(raw);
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
      where: {
        deletedAt: null,
        ...(body.status && ACCOUNT_STATUSES.includes(body.status) ? { status: body.status as never } : { status: { not: "DISABLED" } }),
      },
      select: { id: true },
    });
    await enqueueAccountHealth(accounts.map((a) => a.id));
    await audit(req, "account.health_all", { type: "account" }, { queued: accounts.length });
    return { queued: accounts.length };
  });

  /** Remove dead / banned sessions in one go (super admins). Busy ones are kept. */
  app.post("/cleanup", { preHandler: app.requireSuperAdmin }, async (req) => {
    const rows = await prisma.account.findMany({
      where: { deletedAt: null, status: { in: ["DEAD_SESSION", "BANNED"] } },
      select: { id: true },
    });
    const res = await softDelete(rows.map((r) => r.id));
    await audit(req, "account.cleanup", { type: "account" }, { deleted: res.deleted, skipped: res.skipped.length });
    return res;
  });

  /**
   * Remove every account whose phone does not start with the given country code
   * (super admins). dryRun only counts. Accounts with no known phone yet are
   * removed only with includeUnknown. Busy accounts / accounts in a live order
   * are kept and reported.
   */
  app.post("/delete-by-country", { preHandler: app.requireSuperAdmin }, async (req) => {
    const body = (req.body || {}) as { keepCountryCode?: string; includeUnknown?: boolean; dryRun?: boolean };
    const cc = toEnDigits(String(body.keepCountryCode ?? "98")).replace(/\D/g, "") || "98";
    const rows = await prisma.account.findMany({ where: { deletedAt: null }, select: { id: true, phone: true } });
    const foreign = rows.filter((r) => phoneDigits(r.phone) && !phoneDigits(r.phone).startsWith(cc)).map((r) => r.id);
    const unknown = rows.filter((r) => !phoneDigits(r.phone)).map((r) => r.id);
    const keep = rows.length - foreign.length - unknown.length;
    if (body.dryRun) return { keepCountryCode: cc, keep, foreign: foreign.length, unknown: unknown.length };
    const res = await softDelete([...foreign, ...(body.includeUnknown ? unknown : [])]);
    await audit(req, "account.delete_by_country", { type: "account" }, {
      keepCountryCode: cc,
      deleted: res.deleted,
      skipped: res.skipped.length,
      includeUnknown: Boolean(body.includeUnknown),
    });
    return { keepCountryCode: cc, keep, deleted: res.deleted, skipped: res.skipped.length };
  });

  app.post("/bulk", async (req, reply) => {
    const parsed = bulkAccountsSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const { ids, action, label } = parsed.data;
    const live = await prisma.account.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
    const liveIds = live.map((a) => a.id);
    let result: Record<string, unknown>;
    if (action === "delete") {
      if (req.user.role !== "SUPER_ADMIN") return fail(reply, 403, "SUPER_ADMIN_ONLY");
      result = await softDelete(liveIds);
    } else if (action === "disable") {
      const r = await prisma.account.updateMany({ where: { id: { in: liveIds } }, data: { status: "DISABLED", statusReason: "Disabled by admin" } });
      result = { updated: r.count };
    } else if (action === "enable") {
      const r = await prisma.account.updateMany({
        where: { id: { in: liveIds }, status: "DISABLED" },
        data: { status: "ACTIVE", statusReason: null, floodWaitUntil: null, coolingUntil: null },
      });
      await enqueueAccountHealth(liveIds);
      result = { updated: r.count };
    } else if (action === "label") {
      const r = await prisma.account.updateMany({ where: { id: { in: liveIds } }, data: { label: label?.trim().slice(0, 100) || null } });
      result = { updated: r.count };
    } else {
      await enqueueAccountHealth(liveIds);
      result = { queued: liveIds.length };
    }
    await audit(req, `account.bulk_${action}`, { type: "account" }, { count: liveIds.length, ...(label !== undefined ? { label } : {}) });
    return { ok: true, ...result };
  });

  app.patch("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { label?: string | null; status?: string };
    const exists = await prisma.account.count({ where: { id, deletedAt: null } });
    if (!exists) return fail(reply, 404, "NOT_FOUND");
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
        return fail(reply, 400, "VALIDATION", { fields: { status: "ACTIVE | DISABLED" } });
      }
    }
    const account = await prisma.account.update({
      where: { id },
      data,
      select: { id: true, phone: true, label: true, status: true, username: true },
    });
    if (body.status === "ACTIVE") await enqueueAccountHealth(id);
    await audit(req, body.status ? `account.${body.status === "ACTIVE" ? "enable" : "disable"}` : "account.label", { type: "account", id }, {
      ...(body.label !== undefined ? { label: data.label } : {}),
    });
    return { account };
  });

  app.delete("/:id", { preHandler: app.requireSuperAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const exists = await prisma.account.count({ where: { id, deletedAt: null } });
    if (!exists) return fail(reply, 404, "NOT_FOUND");
    const res = await softDelete([id]);
    if (res.skipped.length) return fail(reply, 409, res.skipped[0].code);
    await audit(req, "account.delete", { type: "account", id });
    return { ok: true };
  });
};

export default accountRoutes;
