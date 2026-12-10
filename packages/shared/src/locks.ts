export const LOCK_KEYS = {
  account: (id: string) => `gmp:lock:account:${id}`,
  order: (id: string) => `gmp:lock:order:${id}`,
  /** Sorted set: member = holder token, score = expiry timestamp (ms) */
  globalSlots: "gmp:sem:global-slots",
  settings: "gmp:cache:settings",
  /** Pool usage snapshot (JSON), shared by the API and the worker */
  poolSnapshot: "gmp:cache:pool-snapshot",
  /** Serialises account imports (dedupe by sessionKey) */
  importLock: "gmp:lock:import",
  /** Data migrations run by one worker only */
  migrationLock: "gmp:lock:migrations",
  workerHeartbeat: "gmp:worker:heartbeat",
  /** Sorted set of spam-limit signals per order: member = accountId, score = ms */
  breakerOrder: (orderId: string) => `gmp:breaker:order:${orderId}`,
  breakerPool: "gmp:breaker:pool",
  /** Pool-wide pause until (ms timestamp) */
  breakerPoolUntil: "gmp:breaker:pool-until",
  /** Internal-error streak of an order's rounds */
  errorStreak: (orderId: string) => `gmp:order:error-streak:${orderId}`,
  /** List of lost accounts waiting to be reported in one message */
  accountsLost: "gmp:notify:accounts-lost",
  /** Hysteresis flags for notifications */
  notifyFlag: (name: string) => `gmp:notify:flag:${name}`,
  /** Single-use download tickets */
  exportTicket: (ticket: string) => `gmp:export:${ticket}`,
  rateLimit: (bucket: string, key: string) => `gmp:rl:${bucket}:${key}`,
  /** A group link sent to the bot, waiting for the admin's "start" tap */
  botPendingLink: (id: string) => `gmp:bot:collect:${id}`,
} as const;

export const LOCK_TTL = {
  accountSec: 120,
  orderSec: 180,
  globalSlotSec: 180,
  settingsSec: 15,
  poolSnapshotSec: 15,
} as const;
