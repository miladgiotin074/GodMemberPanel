import { z } from "zod";

export const proxySettingsSchema = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().min(1).max(65535),
  username: z.string().nullable().optional(),
  password: z.string().nullable().optional(),
});

export const rateLimitSettingsSchema = z.object({
  inviteDelayMinMs: z.coerce.number().int().min(500),
  inviteDelayMaxMs: z.coerce.number().int().min(500),
  joinDelayMs: z.coerce.number().int().min(0),
  leaveDelayMs: z.coerce.number().int().min(0),
  accountSwitchDelayMs: z.coerce.number().int().min(0),
  maxInvitesPerAccountPerHour: z.coerce.number().int().min(1),
  maxInvitesPerAccountPerDay: z.coerce.number().int().min(1),
  maxConcurrentAccountsGlobal: z.coerce.number().int().min(1),
  maxAccountsPerOrder: z.coerce.number().int().min(1),
  floodSleepThresholdSec: z.coerce.number().int().min(0),
  floodCooldownMultiplier: z.coerce.number().min(1),
  peerFloodDisableHours: z.coerce.number().int().min(1),
  maxJoinRetries: z.coerce.number().int().min(0),
});

export const telegramApiSettingsSchema = z.object({
  apiId: z.coerce.number().int().positive(),
  apiHash: z.string().min(1),
});

export const updateSettingsSchema = proxySettingsSchema
  .partial()
  .merge(rateLimitSettingsSchema.partial())
  .merge(telegramApiSettingsSchema.partial());

export const importAccountSchema = z.object({
  phone: z.string().min(5).optional(),
  sessionString: z.string().min(10),
  label: z.string().optional(),
});

export const bulkImportAccountsSchema = z.object({
  items: z.array(importAccountSchema).min(1),
});

export const createOrderSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  groupLink: z.string().min(3),
  targetsText: z.string().min(1),
  maxAccounts: z.coerce.number().int().positive().optional(),
});

export const addAdminSchema = z.object({
  telegramId: z.string().min(1),
  username: z.string().optional(),
  displayName: z.string().optional(),
  role: z.enum(["SUPER_ADMIN", "ADMIN"]).default("ADMIN"),
});

export const parseTargets = (raw: string) => {
  const lines = raw
    .split(/[\n,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const targets: { value: string; kind: "USERNAME" | "PHONE" }[] = [];

  for (const line of lines) {
    let value = line.replace(/^@/, "");
    if (!value || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());

    const digits = value.replace(/[\s\-()]/g, "");
    const isPhone = /^\+?\d{8,15}$/.test(digits);
    if (isPhone) {
      value = digits.startsWith("+") ? digits : `+${digits}`;
      targets.push({ value, kind: "PHONE" });
    } else if (/^[a-zA-Z][\w\d_]{3,31}$/.test(value) || /^[a-zA-Z0-9_]{5,32}$/.test(value)) {
      targets.push({ value, kind: "USERNAME" });
    }
  }

  return targets;
};
