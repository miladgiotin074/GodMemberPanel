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

export type InitDataCheck =
  | { ok: true; user: TelegramWebAppUser }
  | { ok: false; reason: "INVALID_INIT_DATA" | "INIT_DATA_EXPIRED" };

/**
 * Validate Telegram Mini App initData per the official algorithm. maxAgeSec
 * limits how old a signed initData may be (a leaked one stops working soon).
 */
export function checkInitData(initData: string, botToken: string, maxAgeSec = 3600): InitDataCheck {
  if (!initData || !botToken) return { ok: false, reason: "INVALID_INIT_DATA" };

  const params = parseInitData(initData);
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return { ok: false, reason: "INVALID_INIT_DATA" };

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
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "INVALID_INIT_DATA" };

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return { ok: false, reason: "INIT_DATA_EXPIRED" };

  const userRaw = params.get("user");
  if (!userRaw) return { ok: false, reason: "INVALID_INIT_DATA" };
  try {
    return { ok: true, user: JSON.parse(userRaw) as TelegramWebAppUser };
  } catch {
    return { ok: false, reason: "INVALID_INIT_DATA" };
  }
}

/** Old signature: the user or null. */
export function validateInitData(initData: string, botToken: string, maxAgeSec = 3600): TelegramWebAppUser | null {
  const r = checkInitData(initData, botToken, maxAgeSec);
  return r.ok ? r.user : null;
}

/** Admins listed in ADMIN_TELEGRAM_IDS: always active super admins, not editable in the panel. */
export function isEnvAdmin(telegramId: string) {
  return config.adminTelegramIds.includes(String(telegramId));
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
