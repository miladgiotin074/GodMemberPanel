import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  applyMemory,
  availabilityOf,
  knownGroupRef,
  NOW_UTC,
  perAccountCapacity,
  previewMemory,
  prisma,
  recountOrder,
  takeCollected,
  countUnusedCollected,
  usageOf,
  type Prisma,
} from "@gmp/db";
import {
  addTargetsSchema,
  bulkOrdersSchema,
  checkActiveHours,
  cloneOrderSchema,
  createOrderSchema,
  groupKeyOf,
  isValidGroupLink,
  LIVE_ORDER_STATUSES,
  LOCK_KEYS,
  parseTargetsDetailed,
  previewOrderSchema,
  RUNNABLE_ORDER_STATUSES,
  TARGET_GROUPS,
  targetKey,
  TERMINAL_ORDER_STATUSES,
  updateOrderSchema,
  type OrderStatus,
} from "@gmp/shared";
import { publishControl, scheduleOrderRun } from "../lib/queue";
import { accountsWantedFor, hasUsableAccounts, lockedAccounts, pickAccountsForOrder, poolSnapshot } from "../lib/accounts";
import { getSettings } from "../lib/settings";
import { onOrderProgress } from "../lib/progress-bus";
import { redis } from "../lib/redis";
import { fail, HttpError, validationFail } from "../lib/errors";
import { audit } from "../lib/audit";
import { cancelOrder, deleteOrder, orderLocked, pauseOrder, resumeOrder, retryOrder } from "../lib/order-actions";

const ORDER_STATUSES = ["PENDING", "QUEUED", "RUNNING", "PAUSED", "COMPLETED", "FAILED", "CANCELLED", "SCHEDULED"];
const TARGET_STATUSES = ["PENDING", "CLAIMED", "SUCCESS", "ALREADY_MEMBER", "PRIVACY", "INVALID", "FLOOD", "SKIPPED", "FAILED"];

const ORDER_GROUPS: Record<string, OrderStatus[]> = {
  live: ["PENDING", "QUEUED", "RUNNING", "PAUSED", "SCHEDULED"],
  running: ["PENDING", "QUEUED", "RUNNING"],
  scheduled: ["SCHEDULED"],
  paused: ["PAUSED"],
  done: ["COMPLETED"],
  bad: ["FAILED", "CANCELLED"],
};

const MAX_MEMORY_PREVIEW_KEYS = 200_000;
const HOUR = 3600_000;

function statusFilter(raw: string | undefined, allowed: string[]) {
  if (!raw) return undefined;
  const list = raw.split(",").filter((s) => allowed.includes(s));
  return list.length ? list : undefined;
}

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof HttpError) return fail(reply, err.statusCode, err.code, err.details);
  throw err;
}

function memoryOptions(s: Awaited<ReturnType<typeof getSettings>>, ignore: boolean, groupRef: string | null) {
  return {
    groupRef,
    skipMembers: !ignore && s.memorySkipMembers,
    privacyDays: ignore ? 0 : s.memoryPrivacyDays,
    invalidDays: ignore ? 0 : s.memoryInvalidDays,
  };
}

/** Targets finished in the last hour and real adds in the last hour, per order. */
async function ratesOf(orderIds: string[]) {
  const out = new Map<string, { donePerHour: number; addsPerHour: number }>();
  if (!orderIds.length) return out;
  const since = new Date(Date.now() - HOUR);
  const [done, adds] = await Promise.all([
    prisma.orderTarget.groupBy({ by: ["orderId"], where: { orderId: { in: orderIds }, doneAt: { gt: since } }, _count: { _all: true } }),
    prisma.accountActivity.groupBy({
      by: ["orderId"],
      where: { orderId: { in: orderIds }, kind: "ADD", createdAt: { gt: since } },
      _count: { _all: true },
    }),
  ]);
  for (const id of orderIds) out.set(id, { donePerHour: 0, addsPerHour: 0 });
  for (const r of done) out.get(r.orderId)!.donePerHour = r._count._all;
  for (const r of adds) if (r.orderId) out.get(r.orderId)!.addsPerHour = r._count._all;
  return out;
}

function etaOf(o: { totalTargets: number; successCount: number; memberCount: number; failedCount: number; skippedCount: number }, donePerHour: number) {
  const left = Math.max(0, o.totalTargets - o.successCount - o.memberCount - o.failedCount - o.skippedCount);
  if (!left) return null;
  if (!donePerHour) return null;
  return new Date(Date.now() + (left / donePerHour) * HOUR).toISOString();
}

const LIST_SELECT = {
  id: true,
  title: true,
  status: true,
  priority: true,
  groupLink: true,
  groupTitle: true,
  totalTargets: true,
  successCount: true,
  memberCount: true,
  failedCount: true,
  skippedCount: true,
  errorMessage: true,
  waitCode: true,
  waitUntil: true,
  scheduledAt: true,
  lastProgressAt: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  _count: { select: { accounts: true } },
} as const;

async function withRates<T extends { id: string; status: string; totalTargets: number; successCount: number; memberCount: number; failedCount: number; skippedCount: number }>(
  orders: T[],
) {
  const live = orders.filter((o) => LIVE_ORDER_STATUSES.includes(o.status as OrderStatus)).map((o) => o.id);
  const rates = await ratesOf(live);
  return orders.map((o) => {
    const r = rates.get(o.id);
    return { ...o, donePerHour: r?.donePerHour ?? 0, addsPerHour: r?.addsPerHour ?? 0, eta: r ? etaOf(o, r.donePerHour) : null };
  });
}

/** Read targets text with the panel's default country code. */
async function parseWithSettings(text: string) {
  const settings = await getSettings();
  return parseTargetsDetailed(text, { defaultCountryCode: settings.defaultCountryCode });
}

/** Insert targets in chunks (one INSERT per 5000). Returns how many were new. */
async function insertTargets(tx: Prisma.TransactionClient, orderId: string, targets: Array<{ value: string; kind: "USERNAME" | "PHONE" }>) {
  let inserted = 0;
  for (let i = 0; i < targets.length; i += 5000) {
    const res = await tx.orderTarget.createMany({
      data: targets.slice(i, i + 5000).map((t) => ({ orderId, value: t.value, kind: t.kind })),
      skipDuplicates: true,
    });
    inserted += res.count;
  }
  return inserted;
}

/** One-time download ticket: Telegram's downloadFile needs a plain URL (no headers). */
async function ticketOk(req: FastifyRequest, orderId: string) {
  const q = req.query as { ticket?: string };
  if (!q.ticket || !/^[a-f0-9]{32}$/.test(q.ticket)) return false;
  const key = LOCK_KEYS.exportTicket(q.ticket);
  const raw = await redis.multi().get(key).del(key).exec();
  const value = raw?.[0]?.[1] as string | null;
  return value === orderId;
}

const orderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", async (req, reply) => {
    // The CSV download may come with a one-time ticket instead of a token
    if (req.routeOptions.url?.endsWith("/export.csv") && (req.query as { ticket?: string }).ticket) return;
    return app.authenticate(req, reply);
  });

  app.get("/", async (req) => {
    const q = req.query as { status?: string; group?: string; limit?: string; cursor?: string; search?: string };
    const take = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const statuses = q.group && ORDER_GROUPS[q.group] ? ORDER_GROUPS[q.group] : statusFilter(q.status, ORDER_STATUSES);
    const search = q.search?.trim();
    const where: Prisma.OrderWhereInput = {
      ...(statuses ? { status: { in: statuses as OrderStatus[] } } : {}),
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: "insensitive" } },
              { groupLink: { contains: search, mode: "insensitive" } },
              { groupTitle: { contains: search, mode: "insensitive" } },
              { id: search },
            ],
          }
        : {}),
    };
    const orders = await prisma.order.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: LIST_SELECT,
    });
    const hasMore = orders.length > take;
    const page = hasMore ? orders.slice(0, take) : orders;
    const counts = await prisma.order.groupBy({ by: ["status"], _count: true });
    return {
      orders: await withRates(page),
      nextCursor: hasMore ? page[page.length - 1].id : null,
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
    };
  });

  /** What a new order would do: parsing, memory, accounts, duration (debounced by the panel). */
  app.post("/preview", async (req, reply) => {
    const parsed = previewOrderSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const settings = await getSettings();
    const p = await parseWithSettings(parsed.data.targetsText);
    const groupKey = parsed.data.groupLink ? groupKeyOf(parsed.data.groupLink) : null;
    const groupRef = await knownGroupRef(prisma, groupKey);
    const keys = p.targets.slice(0, MAX_MEMORY_PREVIEW_KEYS).map(targetKey);
    const memory = await previewMemory(prisma, keys, memoryOptions(settings, Boolean(parsed.data.ignoreMemory), groupRef));
    const skipped = memory.blacklisted + memory.members + memory.privacy + memory.invalid;
    const work = Math.max(0, p.targets.length - skipped);

    const rows = await poolSnapshot();
    const now = new Date();
    let ready = 0;
    let capacity24h = 0;
    for (const r of rows) {
      const a = availabilityOf(r, settings, now);
      if (a.state === "ready") ready++;
      if (a.state === "ready" || a.state === "limit") {
        const u = usageOf(r);
        capacity24h += Math.max(0, Math.min(settings.maxInvitesPerAccountPerDay - u.invites24h, settings.maxAddsPerAccount24h - u.adds24h));
      }
    }
    const budget = Math.min(parsed.data.maxAccounts || settings.maxAccountsPerOrder, settings.maxAccountsPerOrder);
    const accounts = work ? Math.min(ready, accountsWantedFor(work, settings, budget, parsed.data.parallelAccounts)) : 0;
    // One account: limited by its hourly cap and the average pause between invites
    const avgDelaySec = (settings.inviteDelayMinMs + settings.inviteDelayMaxMs) / 2000 + 3;
    const perAccountHour = Math.min(settings.maxInvitesPerAccountPerHour, Math.floor(3600 / avgDelaySec));
    const etaHours = accounts && perAccountHour ? work / (accounts * perAccountHour) : null;
    return {
      valid: p.targets.length,
      usernames: p.targets.filter((t) => t.kind === "USERNAME").length,
      phones: p.targets.filter((t) => t.kind === "PHONE").length,
      duplicates: p.duplicates,
      invalid: p.invalid.length,
      invalidSamples: p.invalid.slice(0, 10),
      numericIds: p.numericIds.length,
      groupKnown: Boolean(groupRef),
      linkValid: parsed.data.groupLink ? isValidGroupLink(parsed.data.groupLink) : null,
      memory,
      memoryCapped: p.targets.length > MAX_MEMORY_PREVIEW_KEYS,
      work,
      readyAccounts: ready,
      accounts,
      perAccountCapacity: perAccountCapacity(settings),
      capacity24h,
      etaHours,
    };
  });

  app.get("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        accounts: {
          orderBy: [{ inviteCount: "desc" }, { assignedAt: "asc" }],
          include: { account: { select: { id: true, phone: true, username: true, label: true, status: true, statusReason: true, deletedAt: true } } },
        },
        logs: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100 },
      },
    });
    if (!order) return fail(reply, 404, "NOT_FOUND");

    const [targetStats, skipStats, rates, busy] = await Promise.all([
      prisma.orderTarget.groupBy({ by: ["status"], where: { orderId: id }, _count: true }),
      prisma.orderTarget.groupBy({ by: ["lastCode"], where: { orderId: id, status: "SKIPPED" }, _count: true }),
      ratesOf([id]),
      lockedAccounts(order.accounts.map((a) => a.accountId)),
    ]);
    const r = rates.get(id)!;
    const stats = Object.fromEntries(targetStats.map((s) => [s.status, s._count])) as Record<string, number>;
    return {
      order: {
        ...order,
        accounts: order.accounts.map((oa) => ({ ...oa, busy: busy.has(oa.accountId), inGroup: Boolean(oa.joinedAt && !oa.leftAt) })),
        donePerHour: r.donePerHour,
        addsPerHour: r.addsPerHour,
        eta: LIVE_ORDER_STATUSES.includes(order.status as OrderStatus) ? etaOf(order, r.donePerHour) : null,
        locked: await orderLocked(id),
      },
      targetStats: stats,
      skipStats: Object.fromEntries(skipStats.map((s) => [s.lastCode ?? "OTHER", s._count])),
      // kept for older clients
      inviteStats: stats,
    };
  });

  app.get("/:id/targets", async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { status?: string; group?: string; take?: string; skip?: string; cursor?: string; search?: string; format?: string };
    const groupStatuses = q.group ? TARGET_GROUPS.find((g) => g.key === q.group)?.statuses : undefined;
    const statuses = groupStatuses ? [...groupStatuses] : statusFilter(q.status, TARGET_STATUSES);
    const search = q.search?.trim().replace(/^@/, "");
    const where: Prisma.OrderTargetWhereInput = {
      orderId: id,
      ...(statuses ? { status: { in: statuses as never[] } } : {}),
      ...(search ? { value: { contains: search, mode: "insensitive" } } : {}),
    };

    // Plain list for copy / re-use in a new order
    if (q.format === "text") {
      const rows = await prisma.orderTarget.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { value: true, kind: true }, take: 200_000 });
      return { text: rows.map((r) => (r.kind === "USERNAME" ? `@${r.value}` : r.value)).join("\n"), count: rows.length };
    }

    const take = Math.min(Math.max(Number(q.take) || 50, 1), 500);
    // Keyset paging (cursor = "<createdAt ISO>_<id>"); skip is kept for older panel builds
    let cursorWhere: Prisma.OrderTargetWhereInput = {};
    if (q.cursor) {
      const [at, cid] = q.cursor.split("_");
      const date = new Date(at);
      if (cid && !Number.isNaN(date.getTime())) {
        cursorWhere = { OR: [{ createdAt: { gt: date } }, { createdAt: date, id: { gt: cid } }] };
      }
    }
    const [rows, total] = await Promise.all([
      prisma.orderTarget.findMany({
        where: { AND: [where, cursorWhere] },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: take + 1,
        ...(q.cursor ? {} : { skip: Math.max(Number(q.skip) || 0, 0) }),
        select: {
          id: true,
          value: true,
          kind: true,
          status: true,
          attempts: true,
          lastCode: true,
          lastMessage: true,
          lastAccountId: true,
          doneAt: true,
          createdAt: true,
        },
      }),
      prisma.orderTarget.count({ where }),
    ]);
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    // Account names for the "by" column
    const accountIds = [...new Set(page.map((t) => t.lastAccountId).filter((x): x is string => Boolean(x)))];
    const accounts = accountIds.length
      ? await prisma.account.findMany({ where: { id: { in: accountIds } }, select: { id: true, phone: true, username: true } })
      : [];
    const names = new Map(accounts.map((a) => [a.id, a.phone || (a.username ? `@${a.username}` : a.id.slice(0, 8))]));
    const last = page[page.length - 1];
    return {
      targets: page.map((t) => ({
        ...t,
        // older panel builds read these names
        errorCode: t.lastCode,
        errorMessage: t.lastMessage,
        at: t.doneAt,
        account: t.lastAccountId ? names.get(t.lastAccountId) ?? null : null,
      })),
      total,
      nextCursor: hasMore && last ? `${last.createdAt.toISOString()}_${last.id}` : null,
    };
  });

  app.get("/:id/logs", async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { cursor?: string; level?: string; take?: string };
    const take = Math.min(Math.max(Number(q.take) || 100, 1), 300);
    const level = q.level && ["info", "warn", "error"].includes(q.level) ? q.level : undefined;
    const logs = await prisma.orderLog.findMany({
      where: { orderId: id, ...(level ? { level } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = logs.length > take;
    const page = hasMore ? logs.slice(0, take) : logs;
    return { logs: page, nextCursor: hasMore ? page[page.length - 1].id : null };
  });

  app.post("/", async (req, reply) => {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const data = parsed.data;
    if (!isValidGroupLink(data.groupLink)) return fail(reply, 400, "INVALID_GROUP_LINK");
    if (!checkActiveHours(data.activeFrom, data.activeTo)) return fail(reply, 400, "HOURS_INVALID");
    const scheduledAt = data.scheduledAt ? new Date(data.scheduledAt) : null;
    if (scheduledAt && scheduledAt.getTime() < Date.now() - 60_000) return fail(reply, 400, "SCHEDULE_PAST");
    const scheduled = Boolean(scheduledAt && scheduledAt.getTime() > Date.now() + 5_000);

    // Targets: pasted text, or unused collected users (taken inside the transaction)
    const fromCol = data.fromCollection ?? null;
    const { targets } = fromCol ? { targets: [] as Array<{ value: string; kind: "USERNAME" | "PHONE" }> } : await parseWithSettings(data.targetsText ?? "");
    if (!fromCol && !targets.length) return fail(reply, 400, "NO_TARGETS");
    if (fromCol && (await countUnusedCollected(prisma, fromCol.collectionId)) === 0) return fail(reply, 409, "NOT_ENOUGH_COLLECTED");

    const settings = await getSettings();
    const maxAccounts = Math.min(data.maxAccounts || settings.maxAccountsPerOrder, settings.maxAccountsPerOrder);
    if (!(await hasUsableAccounts())) return fail(reply, 409, "NO_ACCOUNTS");

    const groupKey = groupKeyOf(data.groupLink);
    const groupRef = await knownGroupRef(prisma, groupKey);
    const ignoreMemory = Boolean(data.ignoreMemory);

    const order = await prisma
      .$transaction(
      async (tx) => {
        const created = await tx.order.create({
          data: {
            title: data.title || null,
            groupLink: data.groupLink.trim(),
            groupKey,
            groupRef,
            status: scheduled ? "SCHEDULED" : "QUEUED",
            scheduledAt: scheduled ? scheduledAt : null,
            priority: data.priority ?? 2,
            totalTargets: targets.length,
            maxAccounts,
            parallelAccounts: data.parallelAccounts ?? null,
            invitesPerTurn: data.invitesPerTurn ?? null,
            dailyAddCap: data.dailyAddCap ?? null,
            activeFrom: data.activeFrom ?? null,
            activeTo: data.activeTo ?? null,
            ignoreMemory,
            createdById: req.user.sub,
          },
        });
        let list = targets;
        if (fromCol) {
          // Marked used by this order: a collected user never goes into a second order
          const taken = await takeCollected(tx, created.id, fromCol.count, fromCol.collectionId);
          if (!taken.length) throw new HttpError(409, "NOT_ENOUGH_COLLECTED");
          list = taken.map((t) => ({ value: t.username, kind: "USERNAME" as const }));
        }
        const inserted = await insertTargets(tx, created.id, list);
        if (inserted !== targets.length) await tx.order.update({ where: { id: created.id }, data: { totalTargets: inserted } });
        // Blacklist always; earlier results of the same group when it is already known
        const mem = await applyMemory(tx, created.id, { ...memoryOptions(settings, ignoreMemory, groupRef), markApplied: Boolean(groupRef) });
        return { created, inserted, mem };
      },
      { timeout: 120_000 },
    )
      .catch((err: unknown) => {
        if (err instanceof HttpError) return err;
        throw err;
      });
    if (order instanceof HttpError) return fail(reply, order.statusCode, order.code);

    const skipped = order.mem.BLACKLISTED + order.mem.KNOWN_MEMBER + order.mem.KNOWN_PRIVACY + order.mem.KNOWN_INVALID;
    const work = order.inserted - skipped;
    // Only as many accounts as the workload needs; none of them joins the group
    // before it has a target of its own, and more are added on demand.
    const accounts =
      !scheduled && work > 0 ? await pickAccountsForOrder(accountsWantedFor(work, settings, maxAccounts, data.parallelAccounts)) : [];
    if (accounts.length) {
      await prisma.orderAccount.createMany({ data: accounts.map((a) => ({ orderId: order.created.id, accountId: a.id })), skipDuplicates: true });
    }
    const parts = [`سفارش با ${order.inserted} هدف ساخته شد`];
    if (skipped) parts.push(`${skipped} مورد طبق حافظه / لیست سیاه رد شد`);
    if (scheduled) parts.push("زمان‌بندی‌شده");
    else parts.push(accounts.length ? `${accounts.length} اکانت برای شروع` : "اکانت آزاد نیست؛ با آزاد شدن سهمیه شروع می‌شود");
    await prisma.orderLog.create({ data: { orderId: order.created.id, level: "info", message: parts.join(" — ") } });

    await scheduleOrderRun(order.created.id, scheduled ? scheduledAt!.getTime() - Date.now() : 0, order.created.priority);
    await audit(req, "order.create", { type: "order", id: order.created.id }, {
      targets: order.inserted,
      skipped,
      scheduled,
      ...(fromCol ? { fromCollection: fromCol.collectionId ?? "all" } : {}),
    });

    return {
      order: {
        id: order.created.id,
        status: order.created.status,
        totalTargets: order.inserted,
        skipped,
        accountsAssigned: accounts.length,
      },
    };
  });

  /** Edit priority, schedule and per-order limits — also while it runs (applied by the next round). */
  app.patch("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateOrderSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const d = parsed.data;
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return fail(reply, 404, "NOT_FOUND");
    const live = LIVE_ORDER_STATUSES.includes(order.status as OrderStatus);
    // Paused / finished but a round is still wrapping up: wait until it has stopped
    if (!live && (await orderLocked(id))) return fail(reply, 409, "ORDER_STOPPING");

    const activeFrom = d.activeFrom !== undefined ? d.activeFrom : order.activeFrom;
    const activeTo = d.activeTo !== undefined ? d.activeTo : order.activeTo;
    if (!checkActiveHours(activeFrom, activeTo)) return fail(reply, 400, "HOURS_INVALID");

    const settings = await getSettings();
    const data: Prisma.OrderUpdateInput = {};
    if (d.title !== undefined) data.title = d.title || null;
    if (d.priority !== undefined) data.priority = d.priority;
    if (d.maxAccounts !== undefined) data.maxAccounts = Math.min(d.maxAccounts, settings.maxAccountsPerOrder);
    if (d.parallelAccounts !== undefined) data.parallelAccounts = d.parallelAccounts;
    if (d.invitesPerTurn !== undefined) data.invitesPerTurn = d.invitesPerTurn;
    if (d.dailyAddCap !== undefined) data.dailyAddCap = d.dailyAddCap;
    if (d.activeFrom !== undefined) data.activeFrom = d.activeFrom;
    if (d.activeTo !== undefined) data.activeTo = d.activeTo;
    if (d.ignoreMemory !== undefined) data.ignoreMemory = d.ignoreMemory;

    let schedule: "set" | "clear" | null = null;
    if (d.scheduledAt !== undefined) {
      if (!["SCHEDULED", "QUEUED", "PENDING", "PAUSED"].includes(order.status)) return fail(reply, 409, "ORDER_STATE", { status: order.status });
      if (d.scheduledAt) {
        const at = new Date(d.scheduledAt);
        if (at.getTime() < Date.now() + 5_000) return fail(reply, 400, "SCHEDULE_PAST");
        data.scheduledAt = at;
        schedule = "set";
      } else {
        data.scheduledAt = null;
        schedule = "clear";
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.order.update({ where: { id }, data });
      // A not-yet-started order moves between SCHEDULED and QUEUED with its start time
      if (schedule === "set" && ["QUEUED", "PENDING"].includes(row.status)) {
        await tx.order.updateMany({ where: { id, status: { in: ["QUEUED", "PENDING"] } }, data: { status: "SCHEDULED" } });
      } else if (schedule === "clear" && row.status === "SCHEDULED") {
        await tx.order.updateMany({ where: { id, status: "SCHEDULED" }, data: { status: "QUEUED" } });
      }
      await tx.orderLog.create({ data: { orderId: id, level: "info", message: "تنظیمات سفارش توسط ادمین تغییر کرد" } });
      return tx.order.findUniqueOrThrow({ where: { id } });
    });

    if (LIVE_ORDER_STATUSES.includes(updated.status as OrderStatus)) {
      // Priority / start time take effect on the waiting job too
      const delay = updated.status === "SCHEDULED" && updated.scheduledAt ? updated.scheduledAt.getTime() - Date.now() : 0;
      if (!(await orderLocked(id))) await scheduleOrderRun(id, Math.max(0, delay), updated.priority);
      await publishControl(id, "edit");
    }
    await audit(req, "order.edit", { type: "order", id }, d as Record<string, unknown>);
    return { order: updated };
  });

  /** Add targets to an order (duplicates and memory skips are left out). */
  app.post("/:id/targets", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = addTargetsSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return fail(reply, 404, "NOT_FOUND");
    if (TERMINAL_ORDER_STATUSES.includes(order.status as OrderStatus)) return fail(reply, 409, "ORDER_STATE", { status: order.status });
    const { targets, duplicates } = await parseWithSettings(parsed.data.targetsText);
    if (!targets.length) return fail(reply, 400, "NO_TARGETS");
    const settings = await getSettings();

    const res = await prisma.$transaction(
      async (tx) => {
        const inserted = await insertTargets(tx, id, targets);
        const mem = await applyMemory(tx, id, {
          ...memoryOptions(settings, order.ignoreMemory, order.groupRef),
          markApplied: Boolean(order.groupRef) || Boolean(order.memoryAppliedAt),
        });
        await recountOrder(tx, id);
        return { inserted, mem };
      },
      { timeout: 120_000 },
    );
    const skipped = res.mem.BLACKLISTED + res.mem.KNOWN_MEMBER + res.mem.KNOWN_PRIVACY + res.mem.KNOWN_INVALID;
    await prisma.orderLog.create({
      data: { orderId: id, level: "info", message: `${res.inserted} هدف جدید اضافه شد${skipped ? ` — ${skipped} مورد طبق حافظه رد شد` : ""}` },
    });
    if (RUNNABLE_ORDER_STATUSES.includes(order.status as OrderStatus) && !(await orderLocked(id))) await scheduleOrderRun(id, 0, order.priority);
    await audit(req, "order.add_targets", { type: "order", id }, { added: res.inserted, skipped });
    return { added: res.inserted, duplicates: duplicates + (targets.length - res.inserted), skipped };
  });

  /** New order from the remaining and/or failed targets of a finished order. */
  app.post("/:id/clone", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = cloneOrderSchema.safeParse(req.body ?? {});
    if (!parsed.success) return validationFail(reply, parsed.error);
    const src = await prisma.order.findUnique({ where: { id } });
    if (!src) return fail(reply, 404, "NOT_FOUND");
    // A live order would keep working on the same targets
    if (!TERMINAL_ORDER_STATUSES.includes(src.status as OrderStatus)) return fail(reply, 409, "ORDER_STATE", { status: src.status });
    const statuses =
      parsed.data.which === "remaining" ? ["PENDING", "CLAIMED"] : parsed.data.which === "failed" ? ["FAILED", "FLOOD"] : ["PENDING", "CLAIMED", "FAILED", "FLOOD"];
    const settings = await getSettings();

    const created = await prisma.$transaction(
      async (tx) => {
        const order = await tx.order.create({
          data: {
            title: src.title ? `${src.title} (ادامه)` : null,
            groupLink: src.groupLink,
            groupKey: src.groupKey,
            groupRef: src.groupRef,
            groupId: src.groupId,
            groupTitle: src.groupTitle,
            status: "QUEUED",
            priority: src.priority,
            maxAccounts: src.maxAccounts,
            parallelAccounts: src.parallelAccounts,
            invitesPerTurn: src.invitesPerTurn,
            dailyAddCap: src.dailyAddCap,
            activeFrom: src.activeFrom,
            activeTo: src.activeTo,
            ignoreMemory: src.ignoreMemory,
            createdById: req.user.sub,
          },
        });
        const inserted = await tx.$executeRaw`
          INSERT INTO "OrderTarget" ("id", "orderId", "value", "kind", "status", "createdAt")
          SELECT 'c' || substr(md5(random()::text || clock_timestamp()::text || t."id"), 1, 24), ${order.id}, t."value", t."kind",
                 'PENDING', ${NOW_UTC}
          FROM "OrderTarget" t
          WHERE t."orderId" = ${id} AND t."status"::text = ANY(${statuses}::text[])
          ON CONFLICT DO NOTHING`;
        await applyMemory(tx, order.id, { ...memoryOptions(settings, src.ignoreMemory, src.groupRef), markApplied: Boolean(src.groupRef) });
        await recountOrder(tx, order.id);
        await tx.orderLog.create({ data: { orderId: order.id, level: "info", message: `سفارش از روی سفارش قبلی ساخته شد (${inserted} هدف)` } });
        return { order, inserted };
      },
      { timeout: 120_000 },
    );
    if (!created.inserted) {
      await prisma.order.delete({ where: { id: created.order.id } });
      return fail(reply, 409, "NOTHING_TO_RETRY");
    }
    await scheduleOrderRun(created.order.id, 0, created.order.priority);
    await audit(req, "order.clone", { type: "order", id: created.order.id }, { from: id, which: parsed.data.which, targets: created.inserted });
    return { order: { id: created.order.id, totalTargets: created.inserted } };
  });

  app.post("/:id/export-ticket", async (req, reply) => {
    const { id } = req.params as { id: string };
    const exists = await prisma.order.count({ where: { id } });
    if (!exists) return fail(reply, 404, "NOT_FOUND");
    const ticket = randomBytes(16).toString("hex");
    await redis.set(LOCK_KEYS.exportTicket(ticket), id, "EX", 120);
    return { ticket, url: `/api/orders/${id}/export.csv?ticket=${ticket}` };
  });

  /** All results as CSV (UTF-8 with BOM so Excel shows Persian correctly). */
  app.get("/:id/export.csv", async (req, reply) => {
    const { id } = req.params as { id: string };
    if ((req.query as { ticket?: string }).ticket && !(await ticketOk(req, id))) return fail(reply, 401, "TICKET_INVALID");
    const order = await prisma.order.findUnique({ where: { id }, select: { id: true } });
    if (!order) return fail(reply, 404, "NOT_FOUND");

    const accounts = await prisma.account.findMany({
      where: { orderAccounts: { some: { orderId: id } } },
      select: { id: true, phone: true, username: true },
    });
    const names = new Map(accounts.map((a) => [a.id, a.phone || (a.username ? `@${a.username}` : a.id)]));
    const esc = (v: unknown) => {
      const s = v == null ? "" : v instanceof Date ? v.toISOString() : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="order-${id}.csv"`,
      "Cache-Control": "no-store",
    });
    reply.raw.write("﻿target,kind,status,code,message,account,done_at\n");
    let cursor: { createdAt: Date; id: string } | null = null;
    for (;;) {
      const batch: Array<{ id: string; value: string; kind: string; status: string; lastCode: string | null; lastMessage: string | null; lastAccountId: string | null; doneAt: Date | null; createdAt: Date }> =
        await prisma.orderTarget.findMany({
          where: {
            orderId: id,
            ...(cursor ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] } : {}),
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 5000,
          select: { id: true, value: true, kind: true, status: true, lastCode: true, lastMessage: true, lastAccountId: true, doneAt: true, createdAt: true },
        });
      if (!batch.length) break;
      const lines = batch.map((t) =>
        [
          t.kind === "USERNAME" ? `@${t.value}` : t.value,
          t.kind,
          t.status,
          t.lastCode,
          t.lastMessage,
          t.lastAccountId ? names.get(t.lastAccountId) ?? "" : "",
          t.doneAt,
        ]
          .map(esc)
          .join(","),
      );
      if (!reply.raw.write(`${lines.join("\n")}\n`)) await new Promise((r) => reply.raw.once("drain", r));
      const last = batch[batch.length - 1];
      cursor = { createdAt: last.createdAt, id: last.id };
      if (batch.length < 5000) break;
    }
    reply.raw.end();
  });

  app.post("/:id/start-now", async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await prisma.order.updateMany({ where: { id, status: "SCHEDULED" }, data: { status: "QUEUED", scheduledAt: null, waitCode: null, waitUntil: null } });
    if (!res.count) {
      const o = await prisma.order.findUnique({ where: { id }, select: { status: true } });
      return o ? fail(reply, 409, "ORDER_STATE", { status: o.status }) : fail(reply, 404, "NOT_FOUND");
    }
    await prisma.orderLog.create({ data: { orderId: id, level: "info", message: "شروع فوری توسط ادمین" } });
    await scheduleOrderRun(id, 0);
    await audit(req, "order.start_now", { type: "order", id });
    return { ok: true };
  });

  const action = (name: "pause" | "resume" | "cancel", fn: (id: string) => Promise<void>) =>
    app.post(`/:id/${name}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        await fn(id);
      } catch (err) {
        return sendError(reply, err);
      }
      await audit(req, `order.${name}`, { type: "order", id });
      return { ok: true };
    });
  action("pause", pauseOrder);
  action("resume", resumeOrder);
  action("cancel", cancelOrder);

  app.post("/:id/retry", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { includeFailed?: boolean };
    try {
      const res = await retryOrder(id, { includeFailed: Boolean(body.includeFailed) });
      await audit(req, "order.retry", { type: "order", id }, { includeFailed: Boolean(body.includeFailed), pending: res.pending });
      return { ok: true, ...res };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await deleteOrder(id);
    } catch (err) {
      return sendError(reply, err);
    }
    await audit(req, "order.delete", { type: "order", id });
    return { ok: true };
  });

  app.post("/bulk", async (req, reply) => {
    const parsed = bulkOrdersSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const fn = parsed.data.action === "pause" ? pauseOrder : parsed.data.action === "resume" ? resumeOrder : cancelOrder;
    const results: Array<{ id: string; ok: boolean; code?: string }> = [];
    for (const id of parsed.data.ids) {
      try {
        await fn(id);
        results.push({ id, ok: true });
      } catch (err) {
        results.push({ id, ok: false, code: err instanceof HttpError ? err.code : "INTERNAL" });
      }
    }
    await audit(req, `order.bulk_${parsed.data.action}`, { type: "order" }, { ids: parsed.data.ids, ok: results.filter((r) => r.ok).length });
    return { results, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
  });

  /** Live progress (server-sent events over a fetch stream; the token travels in the header). */
  app.get("/:id/stream", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return fail(reply, 404, "NOT_FOUND");

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let closed = false;
    const write = (chunk: string) => {
      if (closed || reply.raw.writableEnded) return;
      try {
        reply.raw.write(chunk);
      } catch {
        /* socket gone */
      }
    };
    const send = (data: unknown) => write(`data: ${JSON.stringify(data)}\n\n`);

    write("retry: 3000\n\n");
    send({
      orderId: id,
      status: order.status,
      successCount: order.successCount,
      memberCount: order.memberCount,
      failedCount: order.failedCount,
      skippedCount: order.skippedCount,
      totalTargets: order.totalTargets,
      waitCode: order.waitCode,
      waitUntil: order.waitUntil,
      at: new Date().toISOString(),
    });

    const off = onOrderProgress(id, send);
    const heartbeat = setInterval(() => write(": ping\n\n"), 15_000);

    req.raw.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
      off();
    });
  });
};

export default orderRoutes;
