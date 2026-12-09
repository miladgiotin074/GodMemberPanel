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
  maxAddsPerAccount24h: z.coerce.number().int().min(1).max(10_000),
  maxJoinsPerAccount24h: z.coerce.number().int().min(1).max(1_000),
  parallelAccountsPerOrder: z.coerce.number().int().min(1).max(100),
  leaveAfterOrder: z.boolean(),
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
  phone: z.string().trim().min(5).max(32).optional(),
  sessionString: z.string().trim().min(10).max(4000),
  label: z.string().trim().max(100).optional(),
  /** Optional client identity the session was created with */
  apiId: z.coerce.number().int().positive().optional(),
  apiHash: z.string().trim().regex(/^[a-f0-9]{32}$/i, "api_hash must be 32 hex characters").optional(),
  deviceModel: z.string().trim().max(100).optional(),
  systemVersion: z.string().trim().max(100).optional(),
  appVersion: z.string().trim().max(100).optional(),
  langCode: z.string().trim().max(10).optional(),
  systemLangCode: z.string().trim().max(10).optional(),
});

export const bulkImportAccountsSchema = z.object({
  items: z.array(importAccountSchema).min(1).max(5000),
});

export const createOrderSchema = z.object({
  title: z.string().trim().max(200).optional(),
  groupLink: z.string().trim().min(3).max(300),
  targetsText: z.string().min(1).max(2_000_000),
  maxAccounts: z.coerce.number().int().positive().max(10_000).optional(),
});

export const addAdminSchema = z.object({
  telegramId: z.string().trim().regex(/^\d{3,20}$/, "Telegram ID must be numeric"),
  username: z.string().optional(),
  displayName: z.string().optional(),
  role: z.enum(["SUPER_ADMIN", "ADMIN"]).default("ADMIN"),
});

export { parseTargets, parseTargetsDetailed, parseGroupLink, isValidGroupLink, type ParsedTarget } from "./parse";
