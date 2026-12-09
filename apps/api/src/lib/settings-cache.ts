import { LOCK_KEYS, LOCK_TTL } from "@gmp/shared";
import { prisma } from "@gmp/db";
import { redis } from "./redis";
import { ensureSettings } from "./settings";

type SettingsRow = Awaited<ReturnType<typeof ensureSettings>>;

let memoryCache: { at: number; value: SettingsRow } | null = null;

export async function getSettingsCached(): Promise<SettingsRow> {
  const now = Date.now();
  if (memoryCache && now - memoryCache.at < LOCK_TTL.settingsSec * 1000) {
    return memoryCache.value;
  }

  try {
    const cached = await redis.get(LOCK_KEYS.settings);
    if (cached) {
      const parsed = JSON.parse(cached) as SettingsRow;
      parsed.updatedAt = new Date(parsed.updatedAt);
      memoryCache = { at: now, value: parsed };
      return parsed;
    }
  } catch {
    /* ignore */
  }

  const s = await ensureSettings();
  memoryCache = { at: now, value: s };
  try {
    await redis.set(LOCK_KEYS.settings, JSON.stringify(s), "EX", LOCK_TTL.settingsSec);
  } catch {
    /* ignore */
  }
  return s;
}

export async function invalidateSettingsCache() {
  memoryCache = null;
  try {
    await redis.del(LOCK_KEYS.settings);
  } catch {
    /* ignore */
  }
}
