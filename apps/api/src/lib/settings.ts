import { prisma } from "@gmp/db";
import { DEFAULT_PROXY, DEFAULT_RATE_LIMITS } from "@gmp/shared";
import { config } from "../config";

export async function ensureSettings() {
  const existing = await prisma.settings.findUnique({ where: { id: 1 } });
  if (existing) return existing;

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
    maxConcurrentAccountsGlobal: s.maxConcurrentAccountsGlobal,
    maxAccountsPerOrder: s.maxAccountsPerOrder,
    floodSleepThresholdSec: s.floodSleepThresholdSec,
    floodCooldownMultiplier: s.floodCooldownMultiplier,
    peerFloodDisableHours: s.peerFloodDisableHours,
    maxJoinRetries: s.maxJoinRetries,
    updatedAt: s.updatedAt,
  };
}
