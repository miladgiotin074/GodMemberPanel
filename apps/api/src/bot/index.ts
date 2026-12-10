import { randomBytes } from "node:crypto";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { prisma } from "@gmp/db";
import { ERROR_FA, isValidGroupLink, LOCK_KEYS, ORDER_STATUS_FA, startOfDayInTz, toFaDigits } from "@gmp/shared";
import { config } from "../config";
import { findActiveAdmin } from "../lib/auth";
import { getSettings } from "../lib/settings";
import { countAvailableAccounts } from "../lib/accounts";
import { redis } from "../lib/redis";
import { startCollection, stopCollection } from "../lib/collections";

let bot: Bot | null = null;
let stopping = false;
let botState: "disabled" | "invalid-token" | "down" | "starting" | "polling" = "down";

export function getBot() {
  return bot;
}

export function getBotState() {
  return botState;
}

const STATUS_FA = ORDER_STATUS_FA;
const fa = (n: number | string) => toFaDigits(n);

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startBot() {
  const token = (config.botToken || "").trim();
  if (!token) {
    botState = "disabled";
    console.warn("[bot] BOT_TOKEN missing — bot disabled");
    return null;
  }

  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    botState = "invalid-token";
    console.error(
      `[bot] BOT_TOKEN format is invalid (length=${token.length}). ` +
        "Set the token from @BotFather in /opt/god-member-panel/.env then restart gmp-api.",
    );
    return null;
  }

  botState = "starting";
  void poll(token);
  return null;
}

function attachHandlers(instance: Bot) {
  instance.command("start", async (ctx) => {
    const from = ctx.from;
    if (!from) return;

    const name = from.first_name || "ادمین";
    try {
      const admin = await findActiveAdmin(from.id);
      if (!admin) {
        await ctx.reply(
          `دسترسی ندارید.\nاین پنل فقط برای ادمین‌های مجاز است.\nTelegram ID شما: ${from.id}`,
        );
        return;
      }

      const text = `سلام ${admin.displayName || name} 👋\n\nپنل آماده است. از دکمه زیر باز کنید.`;
      if (config.publicWebUrl.startsWith("https://")) {
        try {
          await ctx.reply(text, {
            reply_markup: new InlineKeyboard().webApp("باز کردن پنل", config.publicWebUrl),
          });
          return;
        } catch (err) {
          console.error("[bot] webapp button rejected — domain must be set in BotFather", err);
        }
      }
      // Web App buttons need HTTPS; fall back to a plain link
      await ctx.reply(`${text}\n${config.publicWebUrl}`);
    } catch (err) {
      console.error("[bot] /start error", err);
      try {
        await ctx.reply(`سلام ${name}\n${config.publicWebUrl}`);
      } catch {
        /* ignore */
      }
    }
  });

  instance.command("status", async (ctx) => {
    const admin = ctx.from && (await findActiveAdmin(ctx.from.id));
    if (!admin) return ctx.reply("دسترسی ندارید.");

    const settings = await getSettings();
    // "Today" in the panel time zone, not the server clock
    const today = startOfDayInTz(settings.timezone);
    const [running, queued, scheduled, ready, adds, members] = await Promise.all([
      prisma.order.count({ where: { status: "RUNNING" } }),
      prisma.order.count({ where: { status: { in: ["QUEUED", "PENDING"] } } }),
      prisma.order.count({ where: { status: "SCHEDULED" } }),
      countAvailableAccounts(),
      prisma.accountActivity.count({ where: { kind: "ADD", createdAt: { gte: today } } }),
      prisma.inviteResult.count({ where: { status: "ALREADY_MEMBER", createdAt: { gte: today } } }),
    ]);

    await ctx.reply(
      [
        "وضعیت سیستم",
        "",
        `سفارش در حال اجرا: ${fa(running)}`,
        `در صف: ${fa(queued)} · زمان‌بندی‌شده: ${fa(scheduled)}`,
        `اکانت آماده: ${fa(ready)}`,
        `اضافه‌شده امروز: ${fa(adds)} · از قبل عضو: ${fa(members)}`,
      ].join("\n"),
    );
  });

  instance.command("orders", async (ctx) => {
    const admin = ctx.from && (await findActiveAdmin(ctx.from.id));
    if (!admin) return ctx.reply("دسترسی ندارید.");

    const orders = await prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { id: true, title: true, groupTitle: true, status: true, successCount: true, memberCount: true, totalTargets: true },
    });

    if (!orders.length) return ctx.reply("سفارشی وجود ندارد.");

    const text = orders
      .map(
        (o, i) =>
          `${fa(i + 1)}. [${STATUS_FA[o.status] || o.status}] ${o.title || o.groupTitle || o.id.slice(0, 8)} — ${fa(o.successCount)}/${fa(o.totalTargets)}${o.memberCount ? ` (+${fa(o.memberCount)} از قبل عضو)` : ""}`,
      )
      .join("\n");

    await ctx.reply(`آخرین سفارش‌ها:\n\n${text}`);
  });

  instance.command("help", async (ctx) => {
    await ctx.reply(
      "دستورات:\n/start — باز کردن پنل\n/status — وضعیت سیستم\n/orders — آخرین سفارش‌ها\n/collect لینک — جمع‌آوری کاربر از یک گروه\n/help — راهنما\n\nلینک گروه را مستقیم هم می‌توانید بفرستید.",
    );
  });

  // ── Target collection: a group link (command or plain message) → confirm → start
  const askCollect = async (ctx: Context, link: string) => {
    if (!isValidGroupLink(link)) {
      await ctx.reply("لینک گروه معتبر نیست. نمونه: https://t.me/+AbCd… یا https://t.me/groupname یا ‎@groupname");
      return;
    }
    const pendingId = randomBytes(6).toString("hex");
    await redis.set(LOCK_KEYS.botPendingLink(pendingId), link, "EX", 900);
    await ctx.reply(
      `جمع‌آوری کاربر از این گروه؟\n${link}\n\nیک اکانت عضو می‌شود، تاریخچه چت را می‌خواند و کاربران دارای یوزرنیم را نگه می‌دارد (ادمین، ربات و غیرفعال‌ها نه)، بعد از گروه خارج می‌شود.\nفعال بودن کاربر:`,
      {
        link_preview_options: { is_disabled: true },
        reply_markup: new InlineKeyboard()
          .text("۳ روز اخیر", `col:${pendingId}:3`)
          .text("هفته اخیر", `col:${pendingId}:7`)
          .text("ماه اخیر", `col:${pendingId}:30`)
          .row()
          .text("انصراف", `col:${pendingId}:x`),
      },
    );
  };

  instance.command("collect", async (ctx) => {
    const admin = ctx.from && (await findActiveAdmin(ctx.from.id));
    if (!admin) return ctx.reply("دسترسی ندارید.");
    const link = String(ctx.match || "").trim();
    if (!link) return ctx.reply("لینک گروه را بعد از دستور بفرستید:\n/collect https://t.me/+AbCd…");
    await askCollect(ctx, link);
  });

  instance.callbackQuery(/^col:([a-f0-9]{12}):(3|7|30|x)$/, async (ctx) => {
    const admin = await findActiveAdmin(ctx.from.id);
    if (!admin) return ctx.answerCallbackQuery({ text: "دسترسی ندارید" });
    const [, pendingId, choice] = ctx.match as RegExpMatchArray;
    const key = LOCK_KEYS.botPendingLink(pendingId);
    const link = await redis.get(key);
    if (!link) {
      await ctx.answerCallbackQuery({ text: "این درخواست منقضی شده؛ لینک را دوباره بفرستید" });
      return;
    }
    await redis.del(key);
    if (choice === "x") {
      await ctx.answerCallbackQuery();
      await ctx.editMessageText("لغو شد.");
      return;
    }
    try {
      const col = await startCollection({
        groupLink: link,
        activeDays: Number(choice) as 3 | 7 | 30,
        maxMessages: 5000,
        source: "bot",
        createdById: admin.id,
      });
      await prisma.adminAction
        .create({ data: { adminId: admin.id, adminName: admin.displayName || admin.username, action: "collection.start", targetType: "collection", targetId: col.id, details: { groupLink: link, source: "bot" } } })
        .catch(() => undefined);
      const kb = new InlineKeyboard();
      if (config.publicWebUrl.startsWith("https://")) kb.webApp("پیگیری در پنل", `${config.publicWebUrl.replace(/\/+$/, "")}/collect/${col.id}`);
      kb.text("توقف", `colstop:${col.id}`);
      await ctx.answerCallbackQuery({ text: "شروع شد" });
      await ctx.editMessageText(`جمع‌آوری شروع شد ✅\n${link}\nوقتی تمام شود همین‌جا خبر می‌دهم.`, {
        link_preview_options: { is_disabled: true },
        reply_markup: kb,
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(`شروع نشد: ${(code && ERROR_FA[code]) || (err as Error).message}`);
    }
  });

  instance.callbackQuery(/^colstop:([a-z0-9]{10,40})$/, async (ctx) => {
    const admin = await findActiveAdmin(ctx.from.id);
    if (!admin) return ctx.answerCallbackQuery({ text: "دسترسی ندارید" });
    const id = (ctx.match as RegExpMatchArray)[1];
    try {
      await stopCollection(id);
      await ctx.answerCallbackQuery({ text: "متوقف شد؛ اکانت از گروه خارج می‌شود" });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    } catch (err) {
      const code = (err as { code?: string }).code;
      await ctx.answerCallbackQuery({ text: (code && ERROR_FA[code]) || "انجام نشد" });
    }
  });

  // A plain group link from an admin = start a collection
  instance.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/") || /\s/.test(text)) return;
    if (!/^(https?:\/\/)?(t\.me|telegram\.me|telegram\.dog)\/|^@|^\+/i.test(text)) return;
    const admin = await findActiveAdmin(ctx.from.id);
    if (!admin) return;
    await askCollect(ctx, text);
  });

  instance.catch((err) => {
    console.error("[bot] handler error", err);
  });
}

export async function stopBot() {
  stopping = true;
  try {
    await bot?.stop();
  } catch {
    /* ignore */
  }
}

async function poll(token: string) {
  let delay = 2000;
  while (!stopping) {
    const instance = new Bot(token);
    attachHandlers(instance);
    bot = instance;
    try {
      console.log("[bot] connecting to Telegram Bot API directly");
      await instance.start({
        drop_pending_updates: false,
        onStart: (info) => {
          botState = "polling";
          delay = 2000;
          console.log(`[bot] polling started as @${info.username}`);
        },
      });
      botState = "down";
      console.warn("[bot] polling stopped");
    } catch (err) {
      botState = "down";
      const message = err instanceof Error ? err.message : String(err);
      console.error("[bot] polling failed", err);
      if (message.includes("401") || message.toLowerCase().includes("unauthorized")) {
        botState = "invalid-token";
        console.error(
          "[bot] Telegram rejected BOT_TOKEN. Replace BOT_TOKEN in /opt/god-member-panel/.env with the token from @BotFather, then: pm2 restart gmp-api --update-env",
        );
        return;
      }
    }
    try {
      await instance.stop();
    } catch {
      /* ignore */
    }
    if (stopping) return;
    await sleep(delay);
    delay = Math.min(delay * 2, 30_000);
  }
}
