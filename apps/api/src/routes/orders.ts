import type { FastifyPluginAsync } from "fastify";
import { prisma, type Prisma } from "@gmp/db";
import {
  createOrderSchema,
  isValidGroupLink,
  parseTargets,
  TERMINAL_ORDER_STATUSES,
  type OrderStatus,
} from "@gmp/shared";
import { enqueueOrder, joinedAccountsOf, removePendingOrderJobs, scheduleGroupLeave } from "../lib/queue";
import { accountsWantedFor, hasUsableAccounts, pickAccountsForOrder } from "../lib/accounts";
import { getSettings } from "../lib/settings";
import { onOrderProgress } from "../lib/progress-bus";
import { userFromToken } from "../plugins/auth";

const ORDER_STATUSES = ["PENDING", "QUEUED", "RUNNING", "PAUSED", "COMPLETED", "FAILED", "CANCELLED"];
const TARGET_STATUSES = [
  "PENDING",
  "CLAIMED",
  "SUCCESS",
  "ALREADY_MEMBER",
  "PRIVACY",
  "INVALID",
  "FLOOD",
  "SKIPPED",
  "FAILED",
];

const ORDER_GROUPS: Record<string, OrderStatus[]> = {
  live: ["PENDING", "QUEUED", "RUNNING", "PAUSED"],
  done: ["COMPLETED"],
  bad: ["FAILED", "CANCELLED"],
};

function statusFilter(raw: string | undefined, allowed: string[]) {
  if (!raw) return undefined;
  const list = raw.split(",").filter((s) => allowed.includes(s));
  return list.length ? list : undefined;
}

const orderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", async (req, reply) => {
    // EventSource cannot set Authorization headers — allow ?token= for the stream only
    if (req.routeOptions.url?.endsWith("/stream")) {
      const q = req.query as { token?: string };
      if (q.token) {
        const user = await userFromToken(app, q.token);
        if (!user) return reply.code(401).send({ error: "Unauthorized" });
        req.user = user;
        return;
      }
    }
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
            ],
          }
        : {}),
    };
    const orders = await prisma.order.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        title: true,
        status: true,
        groupLink: true,
        groupTitle: true,
        totalTargets: true,
        successCount: true,
        failedCount: true,
        skippedCount: true,
        errorMessage: true,
        createdAt: true,
        startedAt: true,
        finishedAt: true,
        _count: { select: { accounts: true } },
      },
    });
    const hasMore = orders.length > take;
    const page = hasMore ? orders.slice(0, take) : orders;
    return { orders: page, nextCursor: hasMore ? page[page.length - 1].id : null };
  });

  app.get("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        accounts: {
          orderBy: [{ inviteCount: "desc" }, { assignedAt: "asc" }],
          include: {
            account: {
              select: { id: true, phone: true, username: true, label: true, status: true },
            },
          },
        },
        logs: { orderBy: { createdAt: "desc" }, take: 150 },
      },
    });
    if (!order) return reply.code(404).send({ error: "Not found" });

    const targetStats = await prisma.orderTarget.groupBy({
      by: ["status"],
      where: { orderId: id },
      _count: true,
    });

    return {
      order,
      targetStats: Object.fromEntries(targetStats.map((s) => [s.status, s._count])),
      // kept for older clients
      inviteStats: Object.fromEntries(targetStats.map((s) => [s.status, s._count])),
    };
  });

  app.get("/:id/targets", async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { status?: string; take?: string; skip?: string; format?: string };
    const statuses = statusFilter(q.status, TARGET_STATUSES);
    const where: Prisma.OrderTargetWhereInput = {
      orderId: id,
      ...(statuses ? { status: { in: statuses as never[] } } : {}),
    };

    // Plain list for copy / re-use in a new order
    if (q.format === "text") {
      const rows = await prisma.orderTarget.findMany({
        where,
        orderBy: { createdAt: "asc" },
        select: { value: true, kind: true },
        take: 100_000,
      });
      return { text: rows.map((r) => (r.kind === "USERNAME" ? `@${r.value}` : r.value)).join("\n"), count: rows.length };
    }

    const take = Math.min(Math.max(Number(q.take) || 50, 1), 500);
    const skip = Math.max(Number(q.skip) || 0, 0);
    const [targets, total] = await Promise.all([
      prisma.orderTarget.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take,
        skip,
        select: {
          id: true,
          value: true,
          kind: true,
          status: true,
          invites: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { errorCode: true, errorMessage: true, createdAt: true },
          },
        },
      }),
      prisma.orderTarget.count({ where }),
    ]);
    return {
      targets: targets.map(({ invites, ...t }) => ({
        ...t,
        errorCode: invites[0]?.errorCode ?? null,
        errorMessage: invites[0]?.errorMessage ?? null,
        at: invites[0]?.createdAt ?? null,
      })),
      total,
    };
  });

  app.post("/", async (req, reply) => {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    if (!isValidGroupLink(parsed.data.groupLink)) {
      return reply.code(400).send({ error: "Invalid group link" });
    }

    const targets = parseTargets(parsed.data.targetsText);
    if (!targets.length) {
      return reply.code(400).send({ error: "No valid usernames or phone numbers found" });
    }

    const settings = await getSettings();
    const maxAccounts = Math.min(
      parsed.data.maxAccounts || settings.maxAccountsPerOrder,
      settings.maxAccountsPerOrder,
    );

    // Only as many accounts as the workload needs; none of them joins the
    // group before it has a target of its own, and more are added on demand.
    const accounts = await pickAccountsForOrder(accountsWantedFor(targets.length, settings, maxAccounts));
    if (!accounts.length && !(await hasUsableAccounts())) {
      return reply.code(409).send({ error: "No available accounts in pool" });
    }

    const order = await prisma.$transaction(
      async (tx) => {
        const created = await tx.order.create({
          data: {
            title: parsed.data.title || null,
            groupLink: parsed.data.groupLink.trim(),
            status: "QUEUED",
            totalTargets: targets.length,
            maxAccounts,
            createdById: req.user.sub,
          },
        });
        // createMany is one INSERT per chunk instead of one per target
        for (let i = 0; i < targets.length; i += 5000) {
          await tx.orderTarget.createMany({
            data: targets.slice(i, i + 5000).map((t) => ({ orderId: created.id, value: t.value, kind: t.kind })),
            skipDuplicates: true,
          });
        }
        await tx.orderAccount.createMany({
          data: accounts.map((a) => ({ orderId: created.id, accountId: a.id })),
          skipDuplicates: true,
        });
        await tx.orderLog.create({
          data: {
            orderId: created.id,
            level: "info",
            message: accounts.length
              ? `سفارش با ${targets.length} هدف ساخته شد — ${accounts.length} اکانت برای شروع`
              : `سفارش با ${targets.length} هدف ساخته شد — همه اکانت‌ها در استراحت هستند؛ با آزاد شدن سهمیه شروع می‌شود`,
          },
        });
        return created;
      },
      { timeout: 60_000 },
    );

    await enqueueOrder(order.id);

    return {
      order: {
        id: order.id,
        status: order.status,
        totalTargets: order.totalTargets,
        accountsAssigned: accounts.length,
      },
    };
  });

  app.post("/:id/pause", async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await prisma.order.updateMany({
      where: { id, status: { in: ["RUNNING", "QUEUED", "PENDING"] } },
      data: { status: "PAUSED" },
    });
    if (!res.count) return conflict(reply, id, "pause");
    await removePendingOrderJobs(id);
    await prisma.orderLog.create({ data: { orderId: id, level: "warn", message: "سفارش توسط ادمین متوقف شد" } });
    return { ok: true };
  });

  app.post("/:id/resume", async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await prisma.order.updateMany({
      where: { id, status: "PAUSED" },
      data: { status: "QUEUED", errorMessage: null },
    });
    if (!res.count) return conflict(reply, id, "resume");
    await enqueueOrder(id);
    await prisma.orderLog.create({ data: { orderId: id, level: "info", message: "سفارش توسط ادمین ادامه داده شد" } });
    return { ok: true };
  });

  /** Run a failed / cancelled / finished order again for whatever is still pending */
  app.post("/:id/retry", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { includeFailed?: boolean };
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return reply.code(404).send({ error: "Not found" });
    if (!TERMINAL_ORDER_STATUSES.includes(order.status as OrderStatus)) {
      return reply.code(409).send({ error: `Cannot retry from ${order.status}` });
    }

    const settings = await getSettings();
    const result = await prisma.$transaction(async (tx) => {
      let reopened = 0;
      if (body.includeFailed) {
        // Retry targets that failed for reasons another account might overcome
        const r = await tx.orderTarget.updateMany({
          where: { orderId: id, status: { in: ["FAILED", "FLOOD", "SKIPPED"] } },
          data: { status: "PENDING" },
        });
        reopened = r.count;
      }
      await tx.orderTarget.updateMany({ where: { orderId: id, status: "CLAIMED" }, data: { status: "PENDING" } });
      // A fresh start for every open target (tries without a result are counted again)
      await tx.orderTarget.updateMany({ where: { orderId: id, status: "PENDING" }, data: { attempts: 0 } });
      const pending = await tx.orderTarget.count({ where: { orderId: id, status: "PENDING" } });
      if (!pending) return { pending, reopened };

      const counts = await tx.orderTarget.groupBy({ by: ["status"], where: { orderId: id }, _count: true });
      const by = Object.fromEntries(counts.map((c) => [c.status, c._count])) as Record<string, number>;
      await tx.order.update({
        where: { id },
        data: {
          status: "QUEUED",
          retryCount: 0,
          errorMessage: null,
          finishedAt: null,
          successCount: (by.SUCCESS || 0) + (by.ALREADY_MEMBER || 0),
          skippedCount: by.SKIPPED || 0,
          failedCount: (by.FAILED || 0) + (by.INVALID || 0) + (by.PRIVACY || 0) + (by.FLOOD || 0),
        },
      });
      // Give accounts another chance unless they can never work on this group
      await tx.orderAccount.updateMany({
        where: {
          orderId: id,
          skipped: true,
          NOT: [{ skipReason: { startsWith: "NO_INVITE_RIGHTS" } }, { skipReason: { startsWith: "JOIN_FAILED" } }],
        },
        data: { skipped: false, skipReason: null },
      });
      await tx.orderLog.create({
        data: { orderId: id, level: "info", message: `تلاش مجدد توسط ادمین (${pending} هدف باقی‌مانده)` },
      });
      return { pending, reopened };
    });

    if (!result.pending) return reply.code(409).send({ error: "Nothing left to retry" });

    const existing = await prisma.orderAccount.findMany({ where: { orderId: id }, select: { accountId: true, skipped: true } });
    const usable = existing.filter((e) => !e.skipped).length;
    const budget = Math.min(settings.maxAccountsPerOrder, order.maxAccounts || settings.maxAccountsPerOrder);
    const want = Math.max(
      0,
      Math.min(accountsWantedFor(result.pending, settings, budget) - usable, budget - existing.length),
    );
    const fresh = await pickAccountsForOrder(want, existing.map((e) => e.accountId));
    if (fresh.length) {
      await prisma.orderAccount.createMany({
        data: fresh.map((a) => ({ orderId: id, accountId: a.id })),
        skipDuplicates: true,
      });
    }

    await enqueueOrder(id);
    return { ok: true, pending: result.pending, reopened: result.reopened, accountsAdded: fresh.length };
  });

  app.post("/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await prisma.order.updateMany({
      where: { id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    if (!res.count) return conflict(reply, id, "cancel");
    await removePendingOrderJobs(id);
    // Accounts resting inside the group leave it (a running worker leaves on its own)
    const order = await prisma.order.findUnique({ where: { id }, select: { groupLink: true } });
    if (order) await scheduleGroupLeave(id, order.groupLink, await joinedAccountsOf(id)).catch(() => undefined);
    await prisma.orderLog.create({ data: { orderId: id, level: "warn", message: "سفارش توسط ادمین لغو شد" } });
    return { ok: true };
  });

  app.delete("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    // Remember who is still inside the group before the rows disappear
    const before = await prisma.order.findUnique({ where: { id }, select: { groupLink: true } });
    const stillJoined = before ? await joinedAccountsOf(id) : [];
    const res = await prisma.order.deleteMany({
      where: { id, status: { in: TERMINAL_ORDER_STATUSES } },
    });
    if (!res.count) return conflict(reply, id, "delete");
    await removePendingOrderJobs(id);
    if (before) await scheduleGroupLeave(id, before.groupLink, stillJoined).catch(() => undefined);
    return { ok: true };
  });

  // SSE progress stream
  app.get("/:id/stream", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return reply.code(404).send({ error: "Not found" });

    reply.hijack();
    const origin = req.headers.origin;
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": origin || "*",
      Vary: "Origin",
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
      failedCount: order.failedCount,
      skippedCount: order.skippedCount,
      totalTargets: order.totalTargets,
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

async function conflict(
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  id: string,
  action: string,
) {
  const order = await prisma.order.findUnique({ where: { id }, select: { status: true } });
  if (!order) return reply.code(404).send({ error: "Not found" });
  return reply.code(409).send({ error: `Cannot ${action} from ${order.status}` });
}

export default orderRoutes;
