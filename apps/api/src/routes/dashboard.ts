import type { FastifyPluginAsync } from "fastify";
import { availabilityOf, NOW_UTC, prisma } from "@gmp/db";
import { LIVE_ORDER_STATUSES, LOCK_KEYS, startOfDayInTz } from "@gmp/shared";
import { poolSnapshot } from "../lib/accounts";
import { getSettings } from "../lib/settings";
import { redis } from "../lib/redis";
import { proxyHealthCached } from "../lib/proxy";
import { getBotState } from "../bot";

const HOUR = 3600_000;

async function workerState() {
  try {
    const raw = await redis.get(LOCK_KEYS.workerHeartbeat);
    if (!raw) return { ok: false, ageSec: null as number | null, active: 0 };
    const hb = JSON.parse(raw) as { at: number; active?: number };
    const ageSec = Math.round((Date.now() - hb.at) / 1000);
    return { ok: ageSec < 60, ageSec, active: hb.active ?? 0 };
  } catch {
    return { ok: false, ageSec: null, active: 0 };
  }
}

const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get("/", async () => {
    const settings = await getSettings();
    const now = new Date();
    // "Today" starts at midnight in the panel time zone, not the server's
    const todayStart = startOfDayInTz(settings.timezone, now);
    const dayAgo = new Date(now.getTime() - 24 * HOUR);

    const [accountStats, orderStats, liveOrders, addsToday, invitesToday, membersToday, hourly, snapshot, worker, proxy] = await Promise.all([
      prisma.account.groupBy({ by: ["status"], where: { deletedAt: null }, _count: true }),
      prisma.order.groupBy({ by: ["status"], _count: true }),
      prisma.order.findMany({
        where: { status: { in: LIVE_ORDER_STATUSES as never } },
        orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
        take: 20,
        select: {
          id: true,
          title: true,
          groupTitle: true,
          groupLink: true,
          status: true,
          priority: true,
          totalTargets: true,
          successCount: true,
          memberCount: true,
          failedCount: true,
          skippedCount: true,
          waitCode: true,
          waitUntil: true,
          scheduledAt: true,
          createdAt: true,
        },
      }),
      prisma.accountActivity.count({ where: { kind: "ADD", createdAt: { gte: todayStart } } }),
      prisma.accountActivity.count({ where: { kind: "INVITE", createdAt: { gte: todayStart } } }),
      prisma.inviteResult.count({ where: { status: "ALREADY_MEMBER", createdAt: { gte: todayStart } } }),
      prisma.$queryRaw<Array<{ hour: Date; adds: number; invites: number }>>`
        SELECT date_trunc('hour', "createdAt") AS hour,
               count(*) FILTER (WHERE "kind" = 'ADD')::int AS adds,
               count(*) FILTER (WHERE "kind" = 'INVITE')::int AS invites
        FROM "AccountActivity"
        WHERE "createdAt" > ${NOW_UTC} - interval '24 hours' AND "kind" IN ('ADD', 'INVITE')
        GROUP BY 1 ORDER BY 1`,
      poolSnapshot(),
      workerState(),
      proxyHealthCached(settings.proxyHost, settings.proxyPort, Boolean(settings.proxyUsername)).catch(() => null),
    ]);

    const pool = { ready: 0, limit: 0, resting: 0, dead: 0, disabled: 0 };
    let nextFreeAt: number | null = null;
    for (const r of snapshot) {
      const a = availabilityOf(r, settings, now);
      pool[a.state]++;
      const at = a.state === "limit" || a.state === "resting" ? a.freesAt?.getTime() ?? null : null;
      if (at && at > now.getTime() && (nextFreeAt == null || at < nextFreeAt)) nextFreeAt = at;
    }

    // Rate per live order (targets done and real adds in the last hour)
    const ids = liveOrders.map((o) => o.id);
    const since = new Date(now.getTime() - HOUR);
    const [done, adds] = ids.length
      ? await Promise.all([
          prisma.orderTarget.groupBy({ by: ["orderId"], where: { orderId: { in: ids }, doneAt: { gt: since } }, _count: { _all: true } }),
          prisma.accountActivity.groupBy({ by: ["orderId"], where: { orderId: { in: ids }, kind: "ADD", createdAt: { gt: since } }, _count: { _all: true } }),
        ])
      : [[], []];
    const doneMap = new Map(done.map((d) => [d.orderId, d._count._all]));
    const addMap = new Map(adds.map((d) => [d.orderId ?? "", d._count._all]));

    // 24 hourly bars, empty hours included
    const bars: Array<{ hour: string; adds: number; invites: number }> = [];
    const byHour = new Map(hourly.map((h) => [new Date(h.hour).getTime(), h]));
    const firstHour = Math.floor(dayAgo.getTime() / HOUR) * HOUR + HOUR;
    for (let t = firstHour; t <= now.getTime(); t += HOUR) {
      const h = byHour.get(t);
      bars.push({ hour: new Date(t).toISOString(), adds: h?.adds ?? 0, invites: h?.invites ?? 0 });
    }

    const accountMap = Object.fromEntries(accountStats.map((s) => [s.status, s._count])) as Record<string, number>;
    const orderMap = Object.fromEntries(orderStats.map((s) => [s.status, s._count])) as Record<string, number>;
    const totalAccounts = Object.values(accountMap).reduce((a, b) => a + b, 0);

    return {
      totalAccounts,
      availableAccounts: pool.ready,
      runningOrders: (orderMap.RUNNING || 0) + (orderMap.QUEUED || 0) + (orderMap.PENDING || 0),
      scheduledOrders: orderMap.SCHEDULED || 0,
      addsToday,
      membersToday,
      invitesToday: addsToday,
      attemptsToday: invitesToday,
      successRateToday: invitesToday ? Math.round((addsToday / invitesToday) * 100) : null,
      hourly: bars,
      pool,
      nextFreeAt: nextFreeAt ? new Date(nextFreeAt).toISOString() : null,
      accountStats: accountMap,
      orderStats: orderMap,
      liveOrders: liveOrders.map((o) => {
        const donePerHour = doneMap.get(o.id) ?? 0;
        const left = Math.max(0, o.totalTargets - o.successCount - o.memberCount - o.failedCount - o.skippedCount);
        return {
          ...o,
          donePerHour,
          addsPerHour: addMap.get(o.id) ?? 0,
          eta: left && donePerHour ? new Date(now.getTime() + (left / donePerHour) * HOUR).toISOString() : null,
        };
      }),
      // kept for older panel builds
      recentOrders: liveOrders.slice(0, 6),
      health: { worker, bot: getBotState(), proxy },
      timezone: settings.timezone,
      setupIssues: [
        ...(!settings.apiId || !settings.apiHash ? ["API_CREDENTIALS"] : []),
        ...(totalAccounts === 0 ? ["NO_ACCOUNTS"] : []),
        ...(!worker.ok ? ["WORKER_DOWN"] : []),
      ],
    };
  });
};

export default dashboardRoutes;
