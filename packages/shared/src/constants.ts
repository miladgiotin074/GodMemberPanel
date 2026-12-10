export const DEFAULT_PROXY = {
  host: "127.0.0.1",
  port: 10808,
  username: null as string | null,
  password: null as string | null,
};

/** Pacing fields a preset sets. */
export interface PacingValues {
  inviteDelayMinMs: number;
  inviteDelayMaxMs: number;
  joinDelayMs: number;
  accountSwitchDelayMs: number;
  maxInvitesPerAccountPerHour: number;
  maxInvitesPerAccountPerDay: number;
  maxAddsPerAccount24h: number;
  maxJoinsPerAccount24h: number;
  maxContactImportsPerAccount24h: number;
}

export type PresetName = "safe" | "balanced" | "fast";

export const PACING_PRESETS: Record<PresetName, PacingValues> = {
  safe: {
    inviteDelayMinMs: 15_000,
    inviteDelayMaxMs: 35_000,
    joinDelayMs: 8_000,
    accountSwitchDelayMs: 5_000,
    maxInvitesPerAccountPerHour: 20,
    maxInvitesPerAccountPerDay: 100,
    maxAddsPerAccount24h: 25,
    maxJoinsPerAccount24h: 10,
    maxContactImportsPerAccount24h: 15,
  },
  balanced: {
    inviteDelayMinMs: 8_000,
    inviteDelayMaxMs: 20_000,
    joinDelayMs: 5_000,
    accountSwitchDelayMs: 3_000,
    maxInvitesPerAccountPerHour: 30,
    maxInvitesPerAccountPerDay: 150,
    maxAddsPerAccount24h: 40,
    maxJoinsPerAccount24h: 15,
    maxContactImportsPerAccount24h: 30,
  },
  fast: {
    inviteDelayMinMs: 4_000,
    inviteDelayMaxMs: 10_000,
    joinDelayMs: 3_000,
    accountSwitchDelayMs: 2_000,
    maxInvitesPerAccountPerHour: 45,
    maxInvitesPerAccountPerDay: 200,
    maxAddsPerAccount24h: 60,
    maxJoinsPerAccount24h: 20,
    maxContactImportsPerAccount24h: 50,
  },
};

/** The preset whose values all match, or null ("custom"). */
export function matchPreset(s: PacingValues): PresetName | null {
  for (const name of Object.keys(PACING_PRESETS) as PresetName[]) {
    const p = PACING_PRESETS[name];
    if ((Object.keys(p) as (keyof PacingValues)[]).every((k) => Number(s[k]) === p[k])) return name;
  }
  return null;
}

/** Defaults for a fresh install (balanced pacing). Must match the Prisma column defaults. */
export const DEFAULT_RATE_LIMITS = {
  ...PACING_PRESETS.balanced,
  leaveDelayMs: 2000,
  parallelAccountsPerOrder: 5,
  invitesPerTurn: 10,
  leaveAfterOrder: true,
  maxConcurrentAccountsGlobal: 20,
  maxAccountsPerOrder: 50,
  orderConcurrency: 20,
  floodSleepThresholdSec: 60,
  floodCooldownMultiplier: 1.5,
  peerFloodDisableHours: 24,
  maxJoinRetries: 2,
};

export const QUEUE_NAMES = {
  ORDERS: "gmp-orders",
  /** Health checks (and, for jobs queued by older versions, leave jobs) */
  ACCOUNT_HEALTH: "gmp-account-health",
  LEAVE: "gmp-leave",
  NOTIFY: "gmp-notify",
  MAINTENANCE: "gmp-maintenance",
  /** Target collection from group chat history */
  COLLECT: "gmp-collect",
} as const;

export const REDIS_CHANNELS = {
  ORDER_PROGRESS: "gmp:order-progress",
  /** API → worker: an order was paused / cancelled / deleted / edited */
  ORDER_CONTROL: "gmp:order-control",
} as const;

/** Target attempts without a result before a target is given up as FAILED */
export const MAX_TARGET_ATTEMPTS = 4;
/** Connection errors on one target that count as one attempt */
export const TRANSIENTS_PER_ATTEMPT = 5;
/** A claim older than this has no live owner any more */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Soft-deleted accounts are purged after this many days */
export const ACCOUNT_PURGE_DAYS = 7;
/** Import row cap per request */
export const MAX_IMPORT_ROWS = 10_000;
