import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { countUnusedCollected, prisma } from "@gmp/db";
import { createCollectionSchema } from "@gmp/shared";
import { fail, HttpError, validationFail } from "../lib/errors";
import { audit } from "../lib/audit";
import { collectorAccountsAvailable, startCollection, stopCollection } from "../lib/collections";

const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED"];

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof HttpError) return fail(reply, err.statusCode, err.code, err.details);
  throw err;
}

const collectionRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  /** Totals for the panel: unused collected users, free accounts */
  app.get("/stats", async () => {
    const [unused, total, accounts] = await Promise.all([countUnusedCollected(prisma), prisma.collectedUser.count(), collectorAccountsAvailable()]);
    return { unused, total, used: total - unused, accountsAvailable: accounts };
  });

  app.get("/", async (req) => {
    const q = req.query as { cursor?: string; limit?: string };
    const take = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    const rows = await prisma.collection.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const unused = page.length
      ? await prisma.collectedUser.groupBy({ by: ["collectionId"], where: { collectionId: { in: page.map((c) => c.id) }, usedAt: null }, _count: true })
      : [];
    const map = new Map(unused.map((u) => [u.collectionId, u._count]));
    return { collections: page.map((c) => ({ ...c, unused: map.get(c.id) ?? 0 })), nextCursor: hasMore ? page[page.length - 1].id : null };
  });

  app.post("/", async (req, reply) => {
    const parsed = createCollectionSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    try {
      const col = await startCollection({ ...parsed.data, source: "panel", createdById: req.user.sub });
      await audit(req, "collection.start", { type: "collection", id: col.id }, { groupLink: col.groupLink, activeDays: col.activeDays, maxMessages: col.maxMessages });
      return { collection: col };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const col = await prisma.collection.findUnique({ where: { id } });
    if (!col) return fail(reply, 404, "NOT_FOUND");
    const [unused, recent, account, orders] = await Promise.all([
      countUnusedCollected(prisma, id),
      prisma.collectedUser.findMany({
        where: { collectionId: id },
        orderBy: { collectedAt: "desc" },
        take: 30,
        select: { username: true, lastSeen: true, lastSeenAt: true, usedAt: true, usedOrderId: true },
      }),
      col.accountId ? prisma.account.findUnique({ where: { id: col.accountId }, select: { id: true, phone: true, username: true, label: true } }) : null,
      prisma.collectedUser.groupBy({ by: ["usedOrderId"], where: { collectionId: id, usedOrderId: { not: null } }, _count: true }),
    ]);
    return { collection: { ...col, unused, account }, recent, orders: orders.map((o) => ({ orderId: o.usedOrderId, count: o._count })) };
  });

  app.post("/:id/stop", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await stopCollection(id);
    } catch (err) {
      return sendError(reply, err);
    }
    await audit(req, "collection.stop", { type: "collection", id });
    return { ok: true };
  });

  /** Remove the record; the collected users stay (so they are never collected twice). */
  app.delete("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await prisma.collection.deleteMany({ where: { id, status: { in: TERMINAL } } });
    if (!res.count) {
      const c = await prisma.collection.findUnique({ where: { id }, select: { status: true } });
      return c ? fail(reply, 409, "COLLECTION_STATE", { status: c.status }) : fail(reply, 404, "NOT_FOUND");
    }
    await audit(req, "collection.delete", { type: "collection", id });
    return { ok: true };
  });
};

export default collectionRoutes;
