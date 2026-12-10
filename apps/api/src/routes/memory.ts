import type { FastifyPluginAsync } from "fastify";
import { memoryStats, prisma } from "@gmp/db";
import { blacklistAddSchema, parseTargetsDetailed, targetKey } from "@gmp/shared";
import { keyToDisplay } from "@gmp/shared/parse";
import { getSettings } from "../lib/settings";
import { fail, validationFail } from "../lib/errors";
import { audit } from "../lib/audit";

const memoryRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/stats", async () => {
    const stats = await memoryStats(prisma);
    // Names of the groups (from the newest order on each)
    const refs = stats.groups.map((g) => g.groupRef);
    const orders = refs.length
      ? await prisma.order.findMany({
          where: { groupRef: { in: refs } },
          orderBy: { createdAt: "desc" },
          select: { groupRef: true, groupTitle: true, groupLink: true },
        })
      : [];
    const names = new Map<string, { title: string | null; link: string }>();
    for (const o of orders) if (o.groupRef && !names.has(o.groupRef)) names.set(o.groupRef, { title: o.groupTitle, link: o.groupLink });
    return {
      ...stats,
      groups: stats.groups.map((g) => ({ ...g, title: names.get(g.groupRef)?.title ?? null, link: names.get(g.groupRef)?.link ?? null })),
    };
  });

  app.get("/blacklist", async (req) => {
    const q = req.query as { search?: string; cursor?: string; limit?: string };
    const take = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const search = q.search?.trim().replace(/^@/, "").toLowerCase();
    const rows = await prisma.blacklist.findMany({
      where: search ? { key: { contains: search } } : {},
      orderBy: [{ createdAt: "desc" }, { key: "asc" }],
      take: take + 1,
      ...(q.cursor ? { cursor: { key: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    return {
      items: page.map((r) => ({ ...r, display: keyToDisplay(r.key) })),
      total: await prisma.blacklist.count({ where: search ? { key: { contains: search } } : {} }),
      nextCursor: hasMore ? page[page.length - 1].key : null,
    };
  });

  app.post("/blacklist", async (req, reply) => {
    const parsed = blacklistAddSchema.safeParse(req.body);
    if (!parsed.success) return validationFail(reply, parsed.error);
    const settings = await getSettings();
    const { targets, invalid } = parseTargetsDetailed(parsed.data.text, { defaultCountryCode: settings.defaultCountryCode });
    if (!targets.length) return fail(reply, 400, "NO_TARGETS");
    let added = 0;
    for (let i = 0; i < targets.length; i += 5000) {
      const res = await prisma.blacklist.createMany({
        data: targets.slice(i, i + 5000).map((t) => ({
          key: targetKey(t),
          value: t.kind === "USERNAME" ? `@${t.value}` : t.value,
          note: parsed.data.note || null,
          createdById: req.user.sub,
        })),
        skipDuplicates: true,
      });
      added += res.count;
    }
    await audit(req, "blacklist.add", { type: "blacklist" }, { added, total: targets.length });
    return { added, existing: targets.length - added, invalid: invalid.length };
  });

  app.delete("/blacklist", async (req, reply) => {
    const body = (req.body || {}) as { keys?: string[]; all?: boolean };
    if (body.all) {
      if (req.user.role !== "SUPER_ADMIN") return fail(reply, 403, "SUPER_ADMIN_ONLY");
      const res = await prisma.blacklist.deleteMany({});
      await audit(req, "blacklist.clear", { type: "blacklist" }, { removed: res.count });
      return { removed: res.count };
    }
    const keys = Array.isArray(body.keys) ? body.keys.filter((k) => typeof k === "string").slice(0, 5000) : [];
    if (!keys.length) return fail(reply, 400, "VALIDATION");
    const res = await prisma.blacklist.deleteMany({ where: { key: { in: keys } } });
    await audit(req, "blacklist.remove", { type: "blacklist" }, { removed: res.count });
    return { removed: res.count };
  });

  /** Forget what is known about one group (super admins). */
  app.delete("/group/:ref", { preHandler: app.requireSuperAdmin }, async (req) => {
    const { ref } = req.params as { ref: string };
    const res = await prisma.groupMemory.deleteMany({ where: { groupRef: decodeURIComponent(ref) } });
    await audit(req, "memory.clear_group", { type: "memory", id: ref }, { removed: res.count });
    return { removed: res.count };
  });

  /** Forget privacy / invalid notes (super admins). */
  app.delete("/targets", { preHandler: app.requireSuperAdmin }, async (req) => {
    const body = (req.body || {}) as { result?: "PRIVACY" | "INVALID" };
    const res = await prisma.targetMemory.deleteMany({ where: body.result ? { result: body.result } : {} });
    await audit(req, "memory.clear_targets", { type: "memory" }, { removed: res.count, result: body.result ?? "all" });
    return { removed: res.count };
  });
};

export default memoryRoutes;
