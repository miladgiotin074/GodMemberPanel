/**
 * Bot notifications. The worker and the API put events on the gmp-notify queue;
 * this process (which owns the bot) sends them to every active admin who did
 * not switch notifications off. If the bot is down, BullMQ retries with backoff.
 */
import { Worker } from "bullmq";
import { InlineKeyboard } from "grammy";
import { availabilityOf, prisma } from "@gmp/db";
import {
  ACCOUNT_STATUS_FA,
  faDateTime,
  hourInTz,
  LOCK_KEYS,
  QUEUE_NAMES,
  toFaDigits,
  WAIT_FA,
  zonedParts,
  type NotifyEvent,
} from "@gmp/shared";
import { config } from "../config";
import { createRedis, redis } from "../lib/redis";
import { getSettings } from "../lib/settings";
import { notify } from "../lib/queue";
import { poolSnapshot } from "../lib/accounts";
import { getBot, getBotState } from "./index";

type Settings = Awaited<ReturnType<typeof getSettings>>;

let worker: Worker<NotifyEvent> | null = null;
const timers: NodeJS.Timeout[] = [];

const fa = (n: number | string) => toFaDigits(n);

function enabled(ev: NotifyEvent, s: Settings) {
  switch (ev.type) {
    case "ORDER_COMPLETED":
      return s.notifyOrderCompleted;
    case "ORDER_FAILED":
      return s.notifyOrderFailed;
    case "ORDER_STALLED":
      return s.notifyOrderStalled;
    case "BREAKER_TRIPPED":
      // The spam brakes were removed; old queued events are dropped
      return false;
    case "ACCOUNTS_LOST":
      return s.notifyAccountsLost;
    case "POOL_LOW":
      return s.notifyPoolLow;
    case "WORKER_DOWN":
      return s.notifyWorkerDown;
    case "DAILY_REPORT":
      return s.dailyReportHour >= 0;
    case "COLLECTION_DONE":
      return true;
  }
}

async function orderInfo(orderId: string) {
  return prisma.order.findUnique({
    where: { id: orderId },
    select: {
      title: true,
      groupTitle: true,
      groupLink: true,
      totalTargets: true,
      successCount: true,
      memberCount: true,
      failedCount: true,
      skippedCount: true,
      waitCode: true,
      errorMessage: true,
    },
  });
}

function orderName(o: { title: string | null; groupTitle: string | null; groupLink: string }) {
  return o.title || o.groupTitle || o.groupLink;
}

function counts(o: { totalTargets: number; successCount: number; memberCount: number; failedCount: number; skippedCount: number }) {
  return `اضافه شد: ${fa(o.successCount)} · از قبل عضو: ${fa(o.memberCount)} · ناموفق: ${fa(o.failedCount)} · رد شده: ${fa(o.skippedCount)} — از ${fa(o.totalTargets)}`;
}

interface Message {
  text: string;
  path?: string;
  button?: string;
  /** Send only to this admin (e.g. whoever started a collection) */
  adminId?: string | null;
}

async function format(ev: NotifyEvent, s: Settings): Promise<Message | null> {
  switch (ev.type) {
    case "ORDER_COMPLETED": {
      const o = await orderInfo(ev.orderId);
      if (!o) return null;
      return { text: `✅ سفارش «${orderName(o)}» تمام شد\n${counts(o)}`, path: `/orders/${ev.orderId}`, button: "مشاهده سفارش" };
    }
    case "ORDER_FAILED": {
      const o = await orderInfo(ev.orderId);
      if (!o) return null;
      const reason = ev.reason || o.errorMessage || "نامشخص";
      return { text: `❌ سفارش «${orderName(o)}» متوقف شد\nعلت: ${fa(reason)}\n${counts(o)}`, path: `/orders/${ev.orderId}`, button: "مشاهده سفارش" };
    }
    case "ORDER_STALLED": {
      const o = await orderInfo(ev.orderId);
      if (!o) return null;
      const why = o.waitCode ? `\nوضعیت: ${WAIT_FA[o.waitCode] ?? o.waitCode}` : "";
      return {
        text: `⚠️ سفارش «${orderName(o)}» ${fa(ev.hours)} ساعت است پیشرفتی ندارد${why}\n${counts(o)}`,
        path: `/orders/${ev.orderId}`,
        button: "مشاهده سفارش",
      };
    }
    case "BREAKER_TRIPPED": {
      const until = faDateTime(ev.until, s.timezone);
      if (ev.scope === "pool") {
        return {
          text: `🛑 محدودیت اسپم در چند سفارش (${fa(ev.signals)} اکانت) — همه سفارش‌ها تا ${until} صبر می‌کنند.\nاحتمالاً آی‌پی پروکسی یا سرعت زیاد است.`,
          path: "/",
          button: "باز کردن پنل",
        };
      }
      const o = ev.orderId ? await orderInfo(ev.orderId) : null;
      return {
        text: `🛑 ${fa(ev.signals)} اکانت پشت سر هم در سفارش «${o ? orderName(o) : ev.orderId}» محدودیت اسپم گرفتند — سفارش تا ${until} صبر می‌کند.`,
        path: ev.orderId ? `/orders/${ev.orderId}` : "/",
        button: "مشاهده سفارش",
      };
    }
    case "ACCOUNTS_LOST": {
      const lines = ev.accounts
        .slice(0, 20)
        .map((a) => `• ${a.name} — ${ACCOUNT_STATUS_FA[a.status] ?? a.status}`)
        .join("\n");
      const more = ev.accounts.length > 20 ? `\n… و ${fa(ev.accounts.length - 20)} اکانت دیگر` : "";
      return { text: `⚠️ ${fa(ev.accounts.length)} اکانت از دسترس خارج شد:\n${lines}${more}`, path: "/accounts", button: "اکانت‌ها" };
    }
    case "POOL_LOW":
      return {
        text: `⚠️ اکانت آماده کم است: ${fa(ev.ready)} (حد هشدار ${fa(ev.threshold)})\nاکانت جدید اضافه کنید یا منتظر آزاد شدن سهمیه‌ها بمانید.`,
        path: "/accounts",
        button: "اکانت‌ها",
      };
    case "WORKER_DOWN":
      return {
        text: `🚨 ورکر ${fa(Math.round(ev.seconds / 60))} دقیقه است پاسخ نمی‌دهد — سفارش‌ها اجرا نمی‌شوند.\nروی سرور: pm2 logs gmp-worker`,
      };
    case "DAILY_REPORT":
      return dailyReport(s);
    case "COLLECTION_DONE": {
      const c = await prisma.collection.findUnique({ where: { id: ev.collectionId } });
      if (!c) return null;
      const name = c.groupTitle || c.groupLink;
      const unused = await prisma.collectedUser.count({ where: { collectionId: c.id, usedAt: null } });
      const head = c.status === "COMPLETED" ? `✅ جمع‌آوری از «${name}» تمام شد` : `❌ جمع‌آوری از «${name}» ناموفق بود`;
      const lines = [
        head,
        `کاربر جدید: ${fa(c.collected)} · تکراری: ${fa(c.duplicates)} · پیام بررسی‌شده: ${fa(c.scannedMessages)}`,
        `رد شده: ادمین/اکانت خودی ${fa(c.skippedAdmins)} · ربات ${fa(c.skippedBots)} · بدون یوزرنیم ${fa(c.skippedNoUsername)} · غیرفعال ${fa(c.skippedInactive)}`,
        c.errorMessage ? `علت: ${fa(c.errorMessage)}` : "",
        c.note ? fa(c.note) : "",
        unused ? `${fa(unused)} یوزرنیم آماده ساخت سفارش است.` : "",
      ].filter(Boolean);
      return { text: lines.join("\n"), path: unused ? `/orders/new?collection=${c.id}` : `/collect/${c.id}`, button: unused ? "ساخت سفارش" : "مشاهده", adminId: c.createdById };
    }
  }
}

async function dailyReport(s: Settings): Promise<Message> {
  const since = new Date(Date.now() - 24 * 3600_000);
  const [adds, invites, members, done, failed, lost, snapshot] = await Promise.all([
    prisma.accountActivity.count({ where: { kind: "ADD", createdAt: { gt: since } } }),
    prisma.accountActivity.count({ where: { kind: "INVITE", createdAt: { gt: since } } }),
    prisma.inviteResult.count({ where: { status: "ALREADY_MEMBER", createdAt: { gt: since } } }),
    prisma.order.count({ where: { status: "COMPLETED", finishedAt: { gt: since } } }),
    prisma.order.count({ where: { status: "FAILED", finishedAt: { gt: since } } }),
    prisma.account.count({ where: { status: { in: ["BANNED", "DEAD_SESSION"] }, updatedAt: { gt: since }, deletedAt: null } }),
    poolSnapshot(),
  ]);
  const pool = { ready: 0, limit: 0, resting: 0, dead: 0, disabled: 0 };
  const now = new Date();
  for (const r of snapshot) pool[availabilityOf(r, s, now).state]++;
  const live = await prisma.order.count({ where: { status: { in: ["PENDING", "QUEUED", "RUNNING", "SCHEDULED"] } } });
  return {
    text:
      `📊 گزارش ۲۴ ساعت گذشته\n` +
      `اضافه شد: ${fa(adds)} (از ${fa(invites)} دعوت) · از قبل عضو: ${fa(members)}\n` +
      `سفارش تمام‌شده: ${fa(done)} · ناموفق: ${fa(failed)} · در جریان: ${fa(live)}\n` +
      `اکانت از دست رفته: ${fa(lost)}\n` +
      `استخر: آماده ${fa(pool.ready)} · سقف ${fa(pool.limit)} · استراحت ${fa(pool.resting)} · خراب ${fa(pool.dead)}`,
    path: "/",
    button: "باز کردن پنل",
  };
}

class BotUnavailable extends Error {}

async function sendToAdmins(msg: Message) {
  const state = getBotState();
  if (state === "disabled" || state === "invalid-token") return; // nothing will ever be sent
  const bot = getBot();
  if (!bot || state !== "polling") throw new BotUnavailable("bot is not connected");

  const admins = msg.adminId
    ? await prisma.admin.findMany({ where: { id: msg.adminId, isActive: true }, select: { telegramId: true } })
    : await prisma.admin.findMany({ where: { isActive: true, notify: true }, select: { telegramId: true } });
  const https = config.publicWebUrl.startsWith("https://");
  const markup =
    msg.path && https ? { reply_markup: new InlineKeyboard().webApp(msg.button || "باز کردن پنل", `${config.publicWebUrl.replace(/\/+$/, "")}${msg.path}`) } : {};
  let delivered = 0;
  let networkErrors = 0;
  for (const admin of admins) {
    try {
      await bot.api.sendMessage(admin.telegramId, msg.text, markup);
      delivered++;
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      // 403: the admin blocked the bot / never started it — skip that admin
      if (!/\b40[03]\b|blocked|chat not found|deactivated/i.test(text)) networkErrors++;
    }
  }
  if (!delivered && networkErrors) throw new BotUnavailable("sending failed");
}

let missingSince: number | null = null;

async function checkWorker() {
  const s = await getSettings();
  const raw = await redis.get(LOCK_KEYS.workerHeartbeat).catch(() => null);
  const at = raw ? (JSON.parse(raw) as { at: number }).at : null;
  const age = at ? Date.now() - at : null;
  const flag = LOCK_KEYS.notifyFlag("worker-down");
  if (age != null && age < 120_000) {
    missingSince = null;
    await redis.del(flag).catch(() => undefined);
    return;
  }
  missingSince ??= Date.now();
  const downFor = age ?? Date.now() - missingSince;
  if (downFor < 120_000 || !s.notifyWorkerDown) return;
  if (await redis.set(flag, "1", "NX").catch(() => null)) await notify({ type: "WORKER_DOWN", seconds: Math.round(downFor / 1000) });
}

async function checkDailyReport() {
  const s = await getSettings();
  if (s.dailyReportHour < 0) return;
  const now = new Date();
  if (hourInTz(now, s.timezone) !== s.dailyReportHour) return;
  const p = zonedParts(now, s.timezone);
  const flag = LOCK_KEYS.notifyFlag(`daily:${p.year}-${p.month}-${p.day}`);
  if (await redis.set(flag, "1", "EX", 2 * 86_400, "NX").catch(() => null)) await notify({ type: "DAILY_REPORT" });
}

export function startNotifications() {
  worker = new Worker<NotifyEvent>(
    QUEUE_NAMES.NOTIFY,
    async (job) => {
      const s = await getSettings();
      if (!enabled(job.data, s)) return;
      const msg = await format(job.data, s);
      if (msg) await sendToAdmins(msg);
    },
    { connection: createRedis(), concurrency: 1 },
  );
  worker.on("error", (err) => console.error("[notify] worker error", err.message));
  const loop = (fn: () => Promise<void>, ms: number) => {
    const t = setInterval(() => void fn().catch((err) => console.error("[notify]", (err as Error).message)), ms);
    t.unref();
    timers.push(t);
  };
  loop(checkWorker, 60_000);
  loop(checkDailyReport, 60_000);
}

export async function stopNotifications() {
  for (const t of timers) clearInterval(t);
  await worker?.close().catch(() => undefined);
}
