import { LOCK_KEYS, LOCK_TTL } from "@gmp/shared";
import { prisma } from "@gmp/db";
import { redis } from "./redis";

type SettingsRow = Awaited<ReturnType<typeof prisma.settings.findUnique>>;

let memoryCache: { at: number; value: NonNullable<SettingsRow> } | null = null;

export async function getSettingsCached() {
  const now = Date.now();
  if (memoryCache && now - memoryCache.at < LOCK_TTL.settingsSec * 1000) {
    return memoryCache.value;
  }

  try {
    const cached = await redis.get(LOCK_KEYS.settings);
    if (cached) {
      const parsed = JSON.parse(cached) as NonNullable<SettingsRow>;
      // revive dates
      parsed.updatedAt = new Date(parsed.updatedAt);
      memoryCache = { at: now, value: parsed };
      return parsed;
    }
  } catch {
    /* fall through */
  }

  const s = await prisma.settings.findUnique({ where: { id: 1 } });
  if (!s) throw new Error("Settings row missing — start API first");

  memoryCache = { at: now, value: s };
  try {
    await redis.set(LOCK_KEYS.settings, JSON.stringify(s), "EX", LOCK_TTL.settingsSec);
  } catch {
    /* ignore */
  }
  return s;
}

export function invalidateSettingsCache() {
  memoryCache = null;
}
