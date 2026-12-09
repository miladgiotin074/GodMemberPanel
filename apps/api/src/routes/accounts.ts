import type { FastifyPluginAsync } from "fastify";
import { prisma } from "@gmp/db";
import { bulkImportAccountsSchema, importAccountSchema } from "@gmp/shared";
import { enqueueAccountHealth } from "../lib/queue";
import { healthCheckAccount } from "../lib/accounts";

const accountRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async (req) => {
    const q = req.query as { status?: string; search?: string };
    const accounts = await prisma.account.findMany({
      where: {
        ...(q.status ? { status: q.status as never } : {}),
        ...(q.search
          ? {
              OR: [
                { phone: { contains: q.search } },
                { username: { contains: q.search } },
                { label: { contains: q.search } },
              ],
            }
          : {}),
      },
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
        lastUsedAt: true,
        lastHealthAt: true,
        successCount: true,
        failCount: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const stats = await prisma.account.groupBy({
      by: ["status"],
      _count: true,
    });

    return {
      accounts,
      stats: Object.fromEntries(stats.map((s) => [s.status, s._count])),
    };
  });

  app.post("/", async (req, reply) => {
    const parsed = importAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const account = await prisma.account.create({
      data: {
        phone: parsed.data.phone,
        sessionString: parsed.data.sessionString.trim(),
        label: parsed.data.label,
        status: "ACTIVE",
      },
    });

    await enqueueAccountHealth(account.id);
    return { account: { id: account.id, phone: account.phone, status: account.status } };
  });

  app.post("/import", async (req, reply) => {
    const parsed = bulkImportAccountsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const created = [];
    for (const item of parsed.data.items) {
      const account = await prisma.account.create({
        data: {
          phone: item.phone,
          sessionString: item.sessionString.trim(),
          label: item.label,
          status: "ACTIVE",
        },
      });
      created.push(account.id);
      await enqueueAccountHealth(account.id);
    }

    return { imported: created.length, ids: created };
  });

  app.post("/import-text", async (req, reply) => {
    const body = req.body as { text?: string };
    if (!body?.text) return reply.code(400).send({ error: "text required" });

    const lines = body.text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    const items: { phone?: string; sessionString: string; label?: string }[] = [];
    for (const line of lines) {
      // formats: session | phone|session | phone,session | label|phone|session
      const parts = line.split(/[|,;\t]/).map((p) => p.trim()).filter(Boolean);
      if (parts.length === 1) {
        items.push({ sessionString: parts[0] });
      } else if (parts.length === 2) {
        items.push({ phone: parts[0], sessionString: parts[1] });
      } else if (parts.length >= 3) {
        items.push({ label: parts[0], phone: parts[1], sessionString: parts.slice(2).join("|") });
      }
    }

    if (!items.length) return reply.code(400).send({ error: "No valid rows" });

    const ids: string[] = [];
    for (const item of items) {
      const account = await prisma.account.create({
        data: {
          phone: item.phone,
          sessionString: item.sessionString,
          label: item.label,
          status: "ACTIVE",
        },
      });
      ids.push(account.id);
      await enqueueAccountHealth(account.id);
    }

    return { imported: ids.length, ids };
  });

  app.post("/:id/health", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await healthCheckAccount(id);
    if (!result.ok) return reply.code(422).send(result);
    return result;
  });

  app.patch("/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { label?: string; status?: string };
    const account = await prisma.account.update({
      where: { id },
      data: {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.status ? { status: body.status as never } : {}),
      },
      select: {
        id: true,
        phone: true,
        label: true,
        status: true,
        username: true,
      },
    });
    return { account };
  });

  app.delete("/:id", async (req) => {
    const { id } = req.params as { id: string };
    await prisma.account.delete({ where: { id } });
    return { ok: true };
  });
};

export default accountRoutes;
