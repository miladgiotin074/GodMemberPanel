import { Bot, InlineKeyboard } from "grammy";
import { SocksProxyAgent } from "socks-proxy-agent";
import { prisma } from "@gmp/db";
import { config } from "../config";
import { findActiveAdmin } from "../lib/auth";

function botProxyAgent() {
  const auth =
    config.proxyUsername && config.proxyPassword
      ? `${encodeURIComponent(config.proxyUsername)}:${encodeURIComponent(config.proxyPassword)}@`
      : "";
  const url = `socks5://${auth}${config.proxyHost}:${config.proxyPort}`;
  console.log(`[bot] using SOCKS5 ${config.proxyHost}:${config.proxyPort}`);
  return new SocksProxyAgent(url);
}

let bot: Bot | null = null;

export function getBot() {
  return bot;
}

export async function startBot() {
  const token = (config.botToken || "").trim();
  if (!token) {
    console.warn("[bot] BOT_TOKEN missing — bot disabled");
    return null;
  }

  bot = new Bot(token, {
    client: {
      baseFetchConfig: {
        agent: botProxyAgent(),
        compress: true,
      },
    },
  });

  bot.command("start", async (ctx) => {
    const from = ctx.from;
    if (!from) return;

    try {
      const admin = await findActiveAdmin(from.id);
      if (!admin) {
        await ctx.reply(
          "دسترسی ندارید.\nاین پنل فقط برای ادمین‌های مجاز است.\nTelegram ID شما: `" +
            from.id +
            "`",
          { parse_mode: "Markdown" },
        );
        return;
      }

      const keyboard = new InlineKeyboard().webApp("باز کردن پنل", config.publicWebUrl);

      await ctx.reply(
        `سلام ${admin.displayName || from.first_name || "ادمین"}\n\n` +
          `به پنل مدیریت دعوت تلگرام خوش آمدید.\n` +
          `از دکمه زیر مینی‌اپ را باز کنید.\n\n` +
          `آدرس پنل: ${config.publicWebUrl}`,
        { reply_markup: keyboard },
      );
    } catch (err) {
      console.error("[bot] /start error", err);
      try {
        await ctx.reply("خطای داخلی. لاگ سرور را بررسی کنید.");
      } catch {
        /* ignore */
      }
    }
  });

  bot.command("status", async (ctx) => {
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

  bot.command("orders", async (ctx) => {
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

  bot.command("help", async (ctx) => {
    await ctx.reply(
      "دستورات:\n/start — باز کردن پنل\n/status — وضعیت سیستم\n/orders — آخرین سفارش‌ها\n/help — راهنما",
    );
  });

  bot.catch((err) => {
    console.error("[bot] error", err);
  });

  try {
    const me = await bot.api.getMe();
    console.log(`[bot] token ok — @${me.username} (id=${me.id})`);
  } catch (err) {
    console.error("[bot] BOT_TOKEN invalid or Telegram unreachable", err);
    bot = null;
    return null;
  }

  // Don't await forever — start long-polling in background
  bot
    .start({
      onStart: (info) => console.log(`[bot] polling started as @${info.username}`),
    })
    .catch((err) => {
      console.error("[bot] polling crashed", err);
    });

  return bot;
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
