export const LOCK_KEYS = {
  account: (id: string) => `gmp:lock:account:${id}`,
  order: (id: string) => `gmp:lock:order:${id}`,
  /** Sorted set: member = holder token, score = expiry timestamp (ms) */
  globalSlots: "gmp:sem:global-slots",
  settings: "gmp:cache:settings",
} as const;

export const LOCK_TTL = {
  accountSec: 120,
  orderSec: 180,
  globalSlotSec: 180,
  settingsSec: 15,
} as const;
