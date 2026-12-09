export const DEFAULT_PROXY = {
  host: "127.0.0.1",
  port: 10808,
  username: null as string | null,
  password: null as string | null,
};

export const DEFAULT_RATE_LIMITS = {
  inviteDelayMinMs: 2500,
  inviteDelayMaxMs: 6000,
  joinDelayMs: 3000,
  leaveDelayMs: 2000,
  accountSwitchDelayMs: 1500,
  maxInvitesPerAccountPerHour: 40,
  maxInvitesPerAccountPerDay: 200,
  maxAddsPerAccount24h: 40,
  maxJoinsPerAccount24h: 20,
  parallelAccountsPerOrder: 5,
  leaveAfterOrder: true,
  maxConcurrentAccountsGlobal: 20,
  maxAccountsPerOrder: 50,
  floodSleepThresholdSec: 60,
  floodCooldownMultiplier: 1.5,
  peerFloodDisableHours: 24,
  maxJoinRetries: 2,
};

export const QUEUE_NAMES = {
  ORDERS: "gmp-orders",
  ACCOUNT_HEALTH: "gmp-account-health",
} as const;

export const REDIS_CHANNELS = {
  ORDER_PROGRESS: "gmp:order-progress",
} as const;
