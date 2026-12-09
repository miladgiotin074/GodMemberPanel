import { Bot, InlineKeyboard } from "grammy";
import { prisma } from "@gmp/db";
import { config } from "../config";
import { findActiveAdmin } from "../lib/auth";

let bot: Bot | null = null;

export function getBot() {
  return bot;
}

export async function startBot() {
  if (!config.botToken) {
    console.warn("[bot] BOT_TOKEN missing — bot disabled");
    return null;
  }

  bot = new Bot(config.botToken);

  bot.command("start", async (ctx) => {
    const from = ctx.from;
    if (!from) return;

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

    const keyboard = new InlineKeyboard().webApp(
      "🚀 باز کردن پنل",
      config.publicWebUrl,
    );

    await ctx.reply(
      `سلام ${admin.displayName || from.first_name || "ادمین"} 👋\n\n` +
        `به پنل مدیریت دعوت تلگرام خوش آمدید.\n` +
        `از دکمه زیر مینی‌اپ را باز کنید.`,
      { reply_markup: keyboard },
    );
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
      `📊 وضعیت سیستم\n\n` +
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

  bot.start({
    onStart: (info) => console.log(`[bot] @${info.username} started`),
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
