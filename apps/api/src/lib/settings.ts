import { prisma } from "@gmp/db";
import { BOOL_SETTING_KEYS, DEFAULT_PROXY, DEFAULT_RATE_LIMITS, matchPreset, NUMBER_RULES } from "@gmp/shared";
import { config } from "../config";

/**
 * Seed the settings row from .env on the very first start. Later starts never
 * overwrite what an admin chose in the panel; only an empty api_id / api_hash
 * is filled from .env (nothing to overwrite there).
 */
export async function ensureSettings() {
  const existing = await prisma.settings.findUnique({ where: { id: 1 } });
  if (existing) {
    const patch: Record<string, unknown> = {};
    if ((!existing.apiId || existing.apiId === 0) && config.tgApiId) patch.apiId = config.tgApiId;
    if (!existing.apiHash && config.tgApiHash) patch.apiHash = config.tgApiHash;
    if (Object.keys(patch).length) return prisma.settings.update({ where: { id: 1 }, data: patch });
    return existing;
  }

  return prisma.settings.create({
    data: {
      id: 1,
      proxyHost: config.proxyHost || DEFAULT_PROXY.host,
      proxyPort: config.proxyPort || DEFAULT_PROXY.port,
      proxyUsername: config.proxyUsername || null,
      proxyPassword: config.proxyPassword || null,
      apiId: config.tgApiId || 0,
      apiHash: config.tgApiHash || "",
      ...DEFAULT_RATE_LIMITS,
      // Older installs configured this in .env
      parallelAccountsPerOrder:
        Number(process.env.ORDER_PARALLEL_ACCOUNTS) > 0
          ? Math.min(100, Number(process.env.ORDER_PARALLEL_ACCOUNTS))
          : DEFAULT_RATE_LIMITS.parallelAccountsPerOrder,
    },
  });
}

export async function getSettings() {
  const { getSettingsCached } = await import("./settings-cache");
  return getSettingsCached();
}

type SettingsRow = Awaited<ReturnType<typeof getSettings>>;

/** Everything the panel may read — secrets masked. */
export function settingsToPublic(s: SettingsRow) {
  const out: Record<string, unknown> = {
    proxyHost: s.proxyHost,
    proxyPort: s.proxyPort,
    proxyUsername: s.proxyUsername,
    proxyPassword: s.proxyPassword ? "********" : null,
    hasProxyPassword: Boolean(s.proxyPassword),
    apiId: s.apiId,
    apiHash: s.apiHash ? `${s.apiHash.slice(0, 4)}…` : "",
    hasApiHash: Boolean(s.apiHash),
    timezone: s.timezone,
    defaultCountryCode: s.defaultCountryCode,
    preset: matchPreset(s),
    updatedAt: s.updatedAt,
  };
  for (const key of Object.keys(NUMBER_RULES)) {
    if (key === "proxyPort" || key === "apiId") continue;
    out[key] = (s as unknown as Record<string, unknown>)[key];
  }
  for (const key of BOOL_SETTING_KEYS) out[key] = (s as unknown as Record<string, unknown>)[key];
  return out;
}
