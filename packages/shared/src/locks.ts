export const LOCK_KEYS = {
  account: (id: string) => `gmp:lock:account:${id}`,
  globalSlots: "gmp:lock:global-slots",
  settings: "gmp:cache:settings",
} as const;

export const LOCK_TTL = {
  accountSec: 120,
  settingsSec: 15,
} as const;
