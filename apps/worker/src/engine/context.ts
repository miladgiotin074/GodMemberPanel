import { prisma } from "@gmp/db";
import { LOCK_KEYS, RUNNABLE_ORDER_STATUSES, TG_ERROR_FA, faDateTime, type OrderStatus, type TgErrorInfo } from "@gmp/shared";
import type { MtAccount } from "../lib/teleproto";
import type { getSettings } from "../lib/settings";
import { redis } from "../lib/redis";
import { TEMPORARY_REASONS } from "../lib/rate-limit";
import { orderBreakerUntil, poolBreakerUntil } from "./breaker";

export type Settings = Awaited<ReturnType<typeof getSettings>>;

/** Problems no other account can work around — the whole order stops. */
export class OrderStop extends Error {
  constructor(
    public reason: "link" | "full" | "config" | "rights",
    message: string,
  ) {
    super(message);
  }
}

export const STOP_MESSAGES: Record<OrderStop["reason"], string> = {
  link: "لینک گروه قابل استفاده نیست",
  full: "ظرفیت گروه پر است",
  config: "تنظیمات اتصال تلگرام (api_id / پروکسی) کامل یا معتبر نیست",
  rights: "اکانت‌ها اجازه افزودن عضو به این گروه را ندارند",
};

export const ORDER_SELECT = {
  id: true,
  status: true,
  groupLink: true,
  groupKey: true,
  groupRef: true,
  priority: true,
  maxAccounts: true,
  parallelAccounts: true,
  invitesPerTurn: true,
  dailyAddCap: true,
  activeFrom: true,
  activeTo: true,
  ignoreMemory: true,
  memoryAppliedAt: true,
  scheduledAt: true,
  retryCount: true,
  startedAt: true,
  waitCode: true,
  waitUntil: true,
} as const;

export type OrderRow = {
  id: string;
  status: string;
  groupLink: string;
  groupKey: string | null;
  groupRef: string | null;
  priority: number;
  maxAccounts: number | null;
  parallelAccounts: number | null;
  invitesPerTurn: number | null;
  dailyAddCap: number | null;
  activeFrom: number | null;
  activeTo: number | null;
  ignoreMemory: boolean;
  memoryAppliedAt: Date | null;
  scheduledAt: Date | null;
  retryCount: number;
  startedAt: Date | null;
  waitCode: string | null;
  waitUntil: Date | null;
};

export type OrderAccountRow = {
  id: string;
  joinedAt: Date | null;
  leftAt: Date | null;
  joinedByUs: boolean;
  restUntil: Date | null;
  failStreak: number;
  account: MtAccount & {
    id: string;
    phone: string | null;
    username: string | null;
    status: string;
    floodWaitUntil: Date | null;
    coolingUntil: Date | null;
    contactsBlockedUntil: Date | null;
    lastUsedAt: Date | null;
    deletedAt: Date | null;
  };
};

export interface RoundStats {
  /** targets that reached a final result in this round */
  processed: number;
  /** accounts that could not reach Telegram (proxy / network) */
  networkFailures: number;
  /** accounts that actually connected this round */
  connected: number;
  /** turns that found no free global connection slot */
  noSlot: number;
  /** turns that found the account busy elsewhere */
  busy: number;
}

/** Shared state of one round of an order (all its account turns). */
export class RoundCtx {
  stop: OrderStop | null = null;
  readonly stats: RoundStats = { processed: 0, networkFailures: 0, connected: 0, noSlot: 0, busy: 0 };
  /** Successful adds this order may still make in its rolling 24 h (dailyAddCap), null = no cap */
  addsLeft: number | null = null;
  /** No new account turns start after this moment (running turns end naturally) */
  readonly deadline: number;
  memoryApplying = false;
  private lastCheck = Date.now();

  constructor(
    public order: OrderRow,
    public settings: Settings,
    private readonly ctl: AbortController,
    roundMs: number,
  ) {
    this.deadline = Date.now() + roundMs;
  }

  get orderId() {
    return this.order.id;
  }

  get signal() {
    return this.ctl.signal;
  }

  get aborted() {
    return this.ctl.signal.aborted;
  }

  abort(reason: string) {
    if (!this.ctl.signal.aborted) this.ctl.abort(reason);
  }

  fail(stop: OrderStop) {
    this.stop ??= stop;
    this.abort("stop");
  }

  /**
   * Should the turns stop? In-memory first (abort signal, OrderStop); every
   * 15 s also the order status and the breakers from the database / Redis,
   * because a control message may have been lost.
   */
  async shouldStop(): Promise<boolean> {
    if (this.ctl.signal.aborted || this.stop) return true;
    if (Date.now() - this.lastCheck < 15_000) return false;
    this.lastCheck = Date.now();
    try {
      const o = await prisma.order.findUnique({ where: { id: this.orderId }, select: { status: true } });
      if (!o) this.abort("delete");
      else if (!RUNNABLE_ORDER_STATUSES.includes(o.status as OrderStatus)) this.abort(o.status === "PAUSED" ? "pause" : "status");
      else if (await poolBreakerUntil()) this.abort("pool-breaker");
      else if (await orderBreakerUntil(this.orderId)) this.abort("breaker");
    } catch {
      /* database / Redis blip: keep going, the next request tells */
    }
    return this.ctl.signal.aborted;
  }
}

export function label(account: { phone: string | null; username: string | null; id: string }) {
  return account.phone || (account.username ? `@${account.username}` : account.id.slice(0, 8));
}

export function faReason(info: TgErrorInfo) {
  return TG_ERROR_FA[info.code] ? `${TG_ERROR_FA[info.code]} (${info.code})` : info.code;
}

export function faTime(d: Date, settings: { timezone?: string | null }) {
  return faDateTime(d, settings.timezone);
}

/** Still inside the group from an earlier round of this order? */
export function isMember(oa: { joinedAt: Date | null; leftAt: Date | null }) {
  return Boolean(oa.joinedAt && !oa.leftAt);
}

/** Skip for this run only (quota, flood wait…) or permanently for this order (no rights, dead…) */
export async function skipAccount(oaId: string, reason: string, extra: { lastError?: string | null } = {}) {
  const temporary = TEMPORARY_REASONS.has(reason);
  await prisma.orderAccount
    .updateMany({
      where: { id: oaId },
      data: { skipped: !temporary, skipReason: reason.slice(0, 200), ...(extra.lastError ? { lastError: extra.lastError.slice(0, 300) } : {}) },
    })
    .catch(() => undefined);
  return temporary;
}

export async function markAccountFailed(
  account: { id: string; phone: string | null; username: string | null },
  status: "DEAD_SESSION" | "BANNED",
  info: TgErrorInfo,
) {
  const reason = `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500);
  await prisma.account.updateMany({ where: { id: account.id }, data: { status, statusReason: reason } });
  // Reported to the admins in one batched message
  await redis
    .rpush(LOCK_KEYS.accountsLost, JSON.stringify({ id: account.id, name: label(account), status, reason }))
    .catch(() => undefined);
}
