import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { createOrderSchema, parseTargets, REDIS_CHANNELS } from "@gmp/shared";
import { enqueueOrder } from "../lib/queue";
import { pickAccountsForOrder } from "../lib/accounts";
import { getSettings } from "../lib/settings";
import { redis } from "../lib/redis";

const orderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", async (req, reply) => {
    // EventSource cannot set Authorization headers — allow ?token=
    if (req.url.includes("/stream")) {
      const q = req.query as { token?: string };
      if (q.token) {
        try {
          const payload = app.jwt.verify<{ sub: string; telegramId: string; role: string }>(q.token);
          req.user = payload;
          return;
        } catch {
          return reply.code(401).send({ error: "Unauthorized" });
        }
      }
    }
    return app.authenticate(req, reply);
  });

  app.get("/", async (req) => {
    const q = req.query as { status?: string; limit?: string };
    const take = Math.min(Number(q.limit || 50), 200);
    const orders = await prisma.order.findMany({
      where: q.status ? { status: q.status as never } : undefined,
      orderBy: { createdAt: "desc" },
      take,
      include: {
        _count: { select: { targets: true, accounts: true } },
      },
    });
    return { orders };
  });

  app.get("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        accounts: {
          include: {
            account: {
              select: {
                id: true,
                phone: true,
                username: true,
                label: true,
                status: true,
              },
            },
          },
        },
        logs: { orderBy: { createdAt: "desc" }, take: 100 },
        _count: { select: { targets: true, invites: true } },
      },
    });
    if (!order) return reply.code(404).send({ error: "Not found" });

    const inviteStats = await prisma.inviteResult.groupBy({
      by: ["status"],
      where: { orderId: id },
      _count: true,
    });

    return {
      order,
      inviteStats: Object.fromEntries(inviteStats.map((s) => [s.status, s._count])),
    };
  });

  app.get("/:id/targets", async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { status?: string; take?: string; skip?: string };
    const take = Math.min(Number(q.take || 100), 500);
    const skip = Number(q.skip || 0);
    const targets = await prisma.orderTarget.findMany({
      where: {
        orderId: id,
        ...(q.status ? { status: q.status as never } : {}),
      },
      orderBy: { createdAt: "asc" },
      take,
      skip,
    });
    return { targets };
  });

  app.post("/", async (req, reply) => {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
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

    const accounts = await pickAccountsForOrder(maxAccounts);
    if (!accounts.length) {
      return reply.code(409).send({ error: "No available accounts in pool" });
    }

    const order = await prisma.order.create({
      data: {
        title: parsed.data.title || `Order ${new Date().toISOString().slice(0, 16)}`,
        groupLink: parsed.data.groupLink.trim(),
        status: "QUEUED",
        totalTargets: targets.length,
        maxAccounts,
        createdById: req.user.sub,
        targets: {
          create: targets.map((t) => ({ value: t.value, kind: t.kind })),
        },
        accounts: {
          create: accounts.map((a) => ({ accountId: a.id })),
        },
        logs: {
          create: {
            level: "info",
            message: `Order created with ${targets.length} targets and ${accounts.length} accounts`,
          },
        },
      },
    });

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
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return reply.code(404).send({ error: "Not found" });
    if (!["RUNNING", "QUEUED"].includes(order.status)) {
      return reply.code(409).send({ error: `Cannot pause from ${order.status}` });
    }
    await prisma.order.update({
      where: { id },
      data: { status: "PAUSED" },
    });
    await prisma.orderLog.create({
      data: { orderId: id, level: "warn", message: "Order paused by admin" },
    });
    return { ok: true };
  });

  app.post("/:id/resume", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return reply.code(404).send({ error: "Not found" });
    if (order.status !== "PAUSED") {
      return reply.code(409).send({ error: `Cannot resume from ${order.status}` });
    }
    await prisma.order.update({
      where: { id },
      data: { status: "QUEUED" },
    });
    await enqueueOrder(id);
    await prisma.orderLog.create({
      data: { orderId: id, level: "info", message: "Order resumed by admin" },
    });
    return { ok: true };
  });

  app.post("/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return reply.code(404).send({ error: "Not found" });
    if (["COMPLETED", "CANCELLED"].includes(order.status)) {
      return reply.code(409).send({ error: `Already ${order.status}` });
    }
    await prisma.order.update({
      where: { id },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    await prisma.orderLog.create({
      data: { orderId: id, level: "warn", message: "Order cancelled by admin" },
    });
    return { ok: true };
  });

  // SSE progress stream
  app.get("/:id/stream", async (req, reply) => {
    const { id } = req.params as { id: string };
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });

    const send = (data: unknown) => {
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const order = await prisma.order.findUnique({ where: { id } });
    if (order) {
      send({
        orderId: id,
        status: order.status,
        successCount: order.successCount,
        failedCount: order.failedCount,
        skippedCount: order.skippedCount,
        totalTargets: order.totalTargets,
        at: new Date().toISOString(),
      });
    }

    const sub = redis.duplicate();
    await sub.subscribe(REDIS_CHANNELS.ORDER_PROGRESS);
    const onMessage = (_channel: string, message: string) => {
      try {
        const payload = JSON.parse(message);
        if (payload.orderId === id) send(payload);
      } catch {
        /* ignore */
      }
    };
    sub.on("message", onMessage);

    const heartbeat = setInterval(() => {
      reply.raw.write(": ping\n\n");
    }, 15000);

    req.raw.on("close", () => {
      clearInterval(heartbeat);
      sub.off("message", onMessage);
      sub.unsubscribe(REDIS_CHANNELS.ORDER_PROGRESS).catch(() => undefined);
      sub.quit().catch(() => undefined);
    });
  });
};

export default orderRoutes;
