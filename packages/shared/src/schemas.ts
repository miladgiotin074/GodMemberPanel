import { z } from "zod";
import { MAX_IMPORT_ROWS } from "./constants";
import { toEnDigits } from "./parse";

/** Numbers typed with Persian / Arabic digits are accepted everywhere. */
const num = () =>
  z.preprocess((v) => {
    if (typeof v === "string") {
      const t = toEnDigits(v).trim();
      return t === "" ? undefined : Number(t);
    }
    return v;
  }, z.number().finite());

const intIn = (min: number, max: number) => num().pipe(z.number().int().min(min).max(max));

export const importAccountSchema = z.object({
  phone: z.string().trim().min(5).max(32).optional(),
  sessionString: z.string().trim().min(10).max(4000),
  label: z.string().trim().max(100).optional(),
  /** Optional client identity the session was created with */
  apiId: num().pipe(z.number().int().positive()).optional(),
  apiHash: z.string().trim().regex(/^[a-f0-9]{32}$/i, "api_hash must be 32 hex characters").optional(),
  deviceModel: z.string().trim().max(100).optional(),
  systemVersion: z.string().trim().max(100).optional(),
  appVersion: z.string().trim().max(100).optional(),
  langCode: z.string().trim().max(10).optional(),
  systemLangCode: z.string().trim().max(10).optional(),
});

export const bulkImportAccountsSchema = z.object({
  items: z.array(importAccountSchema).min(1).max(MAX_IMPORT_ROWS),
});

/** Per-order options shared by create and edit. */
const orderOptions = {
  title: z.string().trim().max(200).optional(),
  maxAccounts: intIn(1, 10_000).optional(),
  priority: intIn(1, 3).optional(),
  /** ISO date; null clears the schedule */
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  parallelAccounts: intIn(1, 100).nullable().optional(),
  invitesPerTurn: intIn(1, 200).nullable().optional(),
  dailyAddCap: intIn(1, 100_000).nullable().optional(),
  activeFrom: intIn(0, 23).nullable().optional(),
  activeTo: intIn(0, 23).nullable().optional(),
  ignoreMemory: z.boolean().optional(),
};

/** Targets of a new order: pasted text, or unused collected users (all collections or one) */
export const fromCollectionSchema = z.object({
  collectionId: z.string().min(1).nullable().optional(),
  count: intIn(1, 100_000),
});

export const createOrderSchema = z
  .object({
    ...orderOptions,
    groupLink: z.string().trim().min(2).max(300),
    targetsText: z.string().max(5_000_000).optional(),
    fromCollection: fromCollectionSchema.optional(),
  })
  .refine((d) => Boolean(d.fromCollection) || Boolean(d.targetsText?.trim()), { message: "targetsText or fromCollection", path: ["targetsText"] });

export const createCollectionSchema = z.object({
  groupLink: z.string().trim().min(2).max(300),
  /** Users seen within 3, 7 or 30 days */
  activeDays: z.union([z.literal(3), z.literal(7), z.literal(30)]).default(7),
  maxMessages: intIn(100, 100_000).default(5000),
  maxUsers: intIn(1, 100_000).nullable().optional(),
  accountId: z.string().min(1).nullable().optional(),
  note: z.string().trim().max(200).optional(),
});

export const updateOrderSchema = z.object(orderOptions);

export const previewOrderSchema = z.object({
  groupLink: z.string().trim().max(300).optional(),
  targetsText: z.string().max(5_000_000),
  ignoreMemory: z.boolean().optional(),
  maxAccounts: intIn(1, 10_000).optional(),
  parallelAccounts: intIn(1, 100).nullable().optional(),
});

export const addTargetsSchema = z.object({
  targetsText: z.string().min(1).max(5_000_000),
});

export const cloneOrderSchema = z.object({
  /** Which targets go into the new order */
  which: z.enum(["remaining", "failed", "remaining_failed"]).default("remaining_failed"),
});

export const bulkOrdersSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(500),
  action: z.enum(["pause", "resume", "cancel"]),
});

export const bulkAccountsSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(5_000),
  action: z.enum(["enable", "disable", "health", "label", "delete"]),
  label: z.string().trim().max(100).nullable().optional(),
});

export const blacklistAddSchema = z.object({
  text: z.string().min(1).max(2_000_000),
  note: z.string().trim().max(200).optional(),
});

export const addAdminSchema = z.object({
  telegramId: z.preprocess(
    (v) => (typeof v === "string" ? toEnDigits(v).trim() : v),
    z.string().regex(/^\d{3,20}$/, "Telegram ID must be numeric"),
  ),
  username: z.string().optional(),
  displayName: z.string().optional(),
  role: z.enum(["SUPER_ADMIN", "ADMIN"]).default("ADMIN"),
});

export {
  parseTargets,
  parseTargetsDetailed,
  parseGroupLink,
  isValidGroupLink,
  groupKeyOf,
  targetKey,
  toEnDigits,
  toFaDigits,
  type ParsedTarget,
} from "./parse";
