import { Bot, InlineKeyboard } from "grammy";
import { prisma } from "@gmp/db";
import { config } from "../config";
import { findActiveAdmin } from "../lib/auth";

let bot: Bot | null = null;
let botState: "disabled" | "invalid-token" | "down" | "starting" | "polling" = "down";

export function getBot() {
  return bot;
}

export function getBotState() {
  return botState;
}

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

      await ctx.reply(
        `سلام ${admin.displayName || name}\n\n` +
          `پنل آماده است.\n${config.publicWebUrl}`,
      );

      const keyboard = new InlineKeyboard().webApp("باز کردن پنل", config.publicWebUrl);
      try {
        await ctx.reply("از دکمه زیر مینی‌اپ را باز کنید.", { reply_markup: keyboard });
      } catch (err) {
        console.error("[bot] webapp button rejected — domain must be set in BotFather", err);
      }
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

    const [running, queued, activeAccounts] = await Promise.all([
      prisma.order.count({ where: { status: "RUNNING" } }),
      prisma.order.count({ where: { status: "QUEUED" } }),
      prisma.account.count({ where: { status: "ACTIVE" } }),
    ]);

    await ctx.reply(
      `وضعیت سیستم\n\n` +
        `سفارش در حال اجرا: ${running}\n` +
        `در صف: ${queued}\n` +
        `اکانت فعال: ${activeAccounts}`,
    );
  });

  instance.command("orders", async (ctx) => {
    const admin = ctx.from && (await findActiveAdmin(ctx.from.id));
    if (!admin) return ctx.reply("دسترسی ندارید.");

    const orders = await prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { id: true, title: true, status: true, successCount: true, totalTargets: true },
    });

    if (!orders.length) return ctx.reply("سفارشی وجود ندارد.");

    const text = orders
      .map(
        (o, i) =>
          `${i + 1}. [${o.status}] ${o.title || o.id.slice(0, 8)} — ${o.successCount}/${o.totalTargets}`,
      )
      .join("\n");

    await ctx.reply(`آخرین سفارش‌ها:\n\n${text}`);
  });

  instance.command("help", async (ctx) => {
    await ctx.reply(
      "دستورات:\n/start — باز کردن پنل\n/status — وضعیت سیستم\n/orders — آخرین سفارش‌ها\n/help — راهنما",
    );
  });

  instance.catch((err) => {
    console.error("[bot] handler error", err);
  });
}

async function poll(token: string) {
  let delay = 2000;
  while (true) {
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
    await sleep(delay);
    delay = Math.min(delay * 2, 30_000);
  }
}

export async function notifyAdmins(message: string) {
  if (!bot) return;
  const admins = await prisma.admin.findMany({ where: { isActive: true } });
  for (const admin of admins) {
    try {
      await bot.api.sendMessage(admin.telegramId, message);
    } catch (err) {
      console.warn("[bot] notify failed for", admin.telegramId, err);
    }
  }
}
