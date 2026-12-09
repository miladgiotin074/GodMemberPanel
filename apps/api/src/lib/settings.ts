import { prisma } from "@gmp/db";
import { DEFAULT_PROXY, DEFAULT_RATE_LIMITS } from "@gmp/shared";
import { config } from "../config";

export async function ensureSettings() {
  const existing = await prisma.settings.findUnique({ where: { id: 1 } });
  if (existing) {
    // Keep DB api/proxy in sync with .env when still empty
    const patch: Record<string, unknown> = {};
    if ((!existing.apiId || existing.apiId === 0) && config.tgApiId) patch.apiId = config.tgApiId;
    if (!existing.apiHash && config.tgApiHash) patch.apiHash = config.tgApiHash;
    if (existing.proxyHost === DEFAULT_PROXY.host && config.proxyHost) {
      patch.proxyHost = config.proxyHost;
      patch.proxyPort = config.proxyPort;
    }
    if (Object.keys(patch).length) {
      return prisma.settings.update({ where: { id: 1 }, data: patch });
    }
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

export function settingsToPublic(s: Awaited<ReturnType<typeof getSettings>>) {
  return {
    proxyHost: s.proxyHost,
    proxyPort: s.proxyPort,
    proxyUsername: s.proxyUsername,
    proxyPassword: s.proxyPassword ? "********" : null,
    hasProxyPassword: Boolean(s.proxyPassword),
    apiId: s.apiId,
    apiHash: s.apiHash ? `${s.apiHash.slice(0, 4)}…` : "",
    hasApiHash: Boolean(s.apiHash),
    inviteDelayMinMs: s.inviteDelayMinMs,
    inviteDelayMaxMs: s.inviteDelayMaxMs,
    joinDelayMs: s.joinDelayMs,
    leaveDelayMs: s.leaveDelayMs,
    accountSwitchDelayMs: s.accountSwitchDelayMs,
    maxInvitesPerAccountPerHour: s.maxInvitesPerAccountPerHour,
    maxInvitesPerAccountPerDay: s.maxInvitesPerAccountPerDay,
    maxAddsPerAccount24h: s.maxAddsPerAccount24h,
    maxJoinsPerAccount24h: s.maxJoinsPerAccount24h,
    parallelAccountsPerOrder: s.parallelAccountsPerOrder,
    leaveAfterOrder: s.leaveAfterOrder,
    maxConcurrentAccountsGlobal: s.maxConcurrentAccountsGlobal,
    maxAccountsPerOrder: s.maxAccountsPerOrder,
    floodSleepThresholdSec: s.floodSleepThresholdSec,
    floodCooldownMultiplier: s.floodCooldownMultiplier,
    peerFloodDisableHours: s.peerFloodDisableHours,
    maxJoinRetries: s.maxJoinRetries,
    updatedAt: s.updatedAt,
  };
}
