/**
 * Validation rules of the panel settings — one source for the server and the
 * panel form, so the form refuses exactly what the server would refuse.
 * Pure TypeScript (no zod): safe for the browser bundle.
 */

export interface NumberRule {
  min: number;
  max: number;
  int?: boolean;
}

export const NUMBER_RULES = {
  proxyPort: { min: 1, max: 65535, int: true },
  apiId: { min: 1, max: 2_147_483_647, int: true },
  inviteDelayMinMs: { min: 2_000, max: 600_000, int: true },
  inviteDelayMaxMs: { min: 2_000, max: 900_000, int: true },
  joinDelayMs: { min: 0, max: 120_000, int: true },
  leaveDelayMs: { min: 0, max: 60_000, int: true },
  accountSwitchDelayMs: { min: 0, max: 120_000, int: true },
  maxInvitesPerAccountPerHour: { min: 1, max: 200, int: true },
  maxInvitesPerAccountPerDay: { min: 1, max: 2_000, int: true },
  maxAddsPerAccount24h: { min: 1, max: 1_000, int: true },
  maxJoinsPerAccount24h: { min: 1, max: 200, int: true },
  maxContactImportsPerAccount24h: { min: 0, max: 500, int: true },
  parallelAccountsPerOrder: { min: 1, max: 100, int: true },
  invitesPerTurn: { min: 1, max: 200, int: true },
  maxConcurrentAccountsGlobal: { min: 1, max: 1_000, int: true },
  maxAccountsPerOrder: { min: 1, max: 10_000, int: true },
  orderConcurrency: { min: 1, max: 100, int: true },
  floodSleepThresholdSec: { min: 0, max: 120, int: true },
  floodCooldownMultiplier: { min: 1, max: 10 },
  peerFloodDisableHours: { min: 1, max: 720, int: true },
  maxJoinRetries: { min: 0, max: 5, int: true },
  breakerWindowMin: { min: 5, max: 240, int: true },
  breakerOrderSignals: { min: 1, max: 50, int: true },
  breakerOrderCooldownMin: { min: 5, max: 1_440, int: true },
  breakerPoolSignals: { min: 1, max: 200, int: true },
  breakerPoolCooldownMin: { min: 5, max: 1_440, int: true },
  memoryPrivacyDays: { min: 0, max: 365, int: true },
  memoryInvalidDays: { min: 0, max: 365, int: true },
  poolLowThreshold: { min: 0, max: 100_000, int: true },
  stallHours: { min: 1, max: 72, int: true },
  dailyReportHour: { min: -1, max: 23, int: true },
  retentionDays: { min: 7, max: 365, int: true },
  autoHealthHours: { min: 0, max: 720, int: true },
} satisfies Record<string, NumberRule>;

export type NumberSettingKey = keyof typeof NUMBER_RULES;

export const BOOL_SETTING_KEYS = [
  "leaveAfterOrder",
  "memorySkipMembers",
  "notifyOrderCompleted",
  "notifyOrderFailed",
  "notifyOrderStalled",
  "notifyBreaker",
  "notifyAccountsLost",
  "notifyPoolLow",
  "notifyWorkerDown",
] as const;

export type BoolSettingKey = (typeof BOOL_SETTING_KEYS)[number];

export const STRING_SETTING_KEYS = [
  "proxyHost",
  "proxyUsername",
  "proxyPassword",
  "apiHash",
  "timezone",
  "defaultCountryCode",
] as const;

export type StringSettingKey = (typeof STRING_SETTING_KEYS)[number];

export interface SettingsIssue {
  field: string;
  /** Stable code (ERROR_FA) or a short Persian text */
  code: string;
  message: string;
}

const fa = (n: number) => String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);

export function isValidTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check a settings patch against the stored values (cross-field rules use the
 * merged result). Numbers must already be numbers.
 */
export function checkSettings(patch: Record<string, unknown>, current: Record<string, unknown> = {}): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key in NUMBER_RULES) {
      const rule = NUMBER_RULES[key as NumberSettingKey] as NumberRule;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push({ field: key, code: "VALIDATION", message: "عدد معتبر وارد کنید" });
      } else if (rule.int && !Number.isInteger(value)) {
        issues.push({ field: key, code: "VALIDATION", message: "عدد صحیح وارد کنید" });
      } else if (value < rule.min || value > rule.max) {
        issues.push({ field: key, code: "VALIDATION", message: `بین ${fa(rule.min)} و ${fa(rule.max)}` });
      }
    } else if ((BOOL_SETTING_KEYS as readonly string[]).includes(key)) {
      if (typeof value !== "boolean") issues.push({ field: key, code: "VALIDATION", message: "مقدار نامعتبر" });
    } else if ((STRING_SETTING_KEYS as readonly string[]).includes(key)) {
      if (value !== null && typeof value !== "string") {
        issues.push({ field: key, code: "VALIDATION", message: "مقدار نامعتبر" });
        continue;
      }
      const v = (value as string | null) ?? "";
      if (key === "proxyHost" && !v.trim()) issues.push({ field: key, code: "VALIDATION", message: "آدرس پروکسی لازم است" });
      if (key === "timezone" && !isValidTimeZone(v)) issues.push({ field: key, code: "VALIDATION", message: "منطقه زمانی نامعتبر است" });
      if (key === "defaultCountryCode" && v && !/^\d{1,4}$/.test(v)) {
        issues.push({ field: key, code: "VALIDATION", message: "فقط عدد، مثل ۹۸" });
      }
      if (key === "apiHash" && v && !/^[a-f0-9]{32}$/i.test(v)) {
        issues.push({ field: key, code: "VALIDATION", message: "api_hash باید ۳۲ کاراکتر هگز باشد" });
      }
    }
  }

  const merged = { ...current, ...patch } as Record<string, number>;
  if (Number(merged.inviteDelayMinMs) > Number(merged.inviteDelayMaxMs)) {
    issues.push({ field: "inviteDelayMinMs", code: "DELAY_RANGE", message: "حداقل نمی‌تواند از حداکثر بیشتر باشد" });
  }
  if (Number(merged.maxInvitesPerAccountPerHour) > Number(merged.maxInvitesPerAccountPerDay)) {
    issues.push({ field: "maxInvitesPerAccountPerHour", code: "HOUR_GT_DAY", message: "سقف ساعتی از سقف ۲۴ ساعته بیشتر است" });
  }
  return issues;
}

/** Working hours: both null, or both 0–23 and different. */
export function checkActiveHours(from: number | null | undefined, to: number | null | undefined) {
  if (from == null && to == null) return true;
  if (from == null || to == null) return false;
  return Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from <= 23 && to >= 0 && to <= 23 && from !== to;
}
