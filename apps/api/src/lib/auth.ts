import crypto from "node:crypto";
import { prisma } from "@gmp/db";
import { config } from "../config";

export interface TelegramWebAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  is_premium?: boolean;
}

function parseInitData(initData: string): URLSearchParams {
  return new URLSearchParams(initData);
}

/** Validate Telegram Mini App initData per official algorithm */
export function validateInitData(initData: string, botToken: string): TelegramWebAppUser | null {
  if (!initData || !botToken) return null;

  const params = parseInitData(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");
  const entries: string[] = [];
  params.sort();
  params.forEach((value, key) => {
    entries.push(`${key}=${value}`);
  });
  const dataCheckString = entries.join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const calculated = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const a = Buffer.from(calculated, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get("auth_date") || 0);
  const maxAge = 60 * 60 * 24; // 24h
  if (!authDate || Date.now() / 1000 - authDate > maxAge) return null;

  const userRaw = params.get("user");
  if (!userRaw) return null;

  try {
    return JSON.parse(userRaw) as TelegramWebAppUser;
  } catch {
    return null;
  }
}

export async function ensureBootstrapAdmins() {
  for (const telegramId of config.adminTelegramIds) {
    await prisma.admin.upsert({
      where: { telegramId },
      create: {
        telegramId,
        role: "SUPER_ADMIN",
        displayName: "Bootstrap Admin",
        isActive: true,
      },
      update: { isActive: true, role: "SUPER_ADMIN" },
    });
  }
}

export async function findActiveAdmin(telegramId: string | number) {
  return prisma.admin.findFirst({
    where: { telegramId: String(telegramId), isActive: true },
  });
}
