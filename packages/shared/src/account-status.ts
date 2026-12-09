import type { AccountStatus } from "./types";

/**
 * Status to keep after a *successful* health check: a manual DISABLED and a
 * still-running flood wait / cooldown survive, everything else becomes ACTIVE.
 */
export function statusAfterHealthyCheck(
  account: {
    status: string;
    statusReason: string | null;
    floodWaitUntil: Date | null;
    coolingUntil: Date | null;
  },
  now = new Date(),
): { status: AccountStatus; statusReason: string | null } {
  if (account.status === "DISABLED") return { status: "DISABLED", statusReason: account.statusReason };
  if (account.floodWaitUntil && account.floodWaitUntil > now) {
    return { status: "FLOOD_WAIT", statusReason: account.statusReason };
  }
  if (account.coolingUntil && account.coolingUntil > now) {
    return { status: "COOLING", statusReason: account.statusReason };
  }
  return { status: "ACTIVE", statusReason: null };
}

/** Columns of Account that make up the teleproto client identity. */
export const MT_ACCOUNT_SELECT = {
  sessionString: true,
  apiId: true,
  apiHash: true,
  deviceModel: true,
  systemVersion: true,
  appVersion: true,
  langCode: true,
  systemLangCode: true,
} as const;
