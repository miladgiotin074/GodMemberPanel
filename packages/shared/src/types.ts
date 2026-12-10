export type AccountStatus =
  | "ACTIVE"
  | "COOLING"
  | "FLOOD_WAIT"
  | "BANNED"
  | "DEAD_SESSION"
  | "DISABLED";

export type OrderStatus =
  | "PENDING"
  | "QUEUED"
  | "RUNNING"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "SCHEDULED";

export type TargetKind = "USERNAME" | "PHONE";

export type InviteResultStatus =
  | "PENDING"
  | "CLAIMED"
  | "SUCCESS"
  | "ALREADY_MEMBER"
  | "PRIVACY"
  | "INVALID"
  | "FLOOD"
  | "SKIPPED"
  | "FAILED";

export type AdminRole = "SUPER_ADMIN" | "ADMIN";

export interface ProxySettings {
  host: string;
  port: number;
  username?: string | null;
  password?: string | null;
}

export interface TelegramApiSettings {
  apiId: number;
  apiHash: string;
}

/** Why a live order is not inviting right now (Order.waitCode). */
export type WaitCode =
  | "QUOTA"
  | "BUSY"
  | "NETWORK"
  | "IDLE"
  | "SCHEDULED"
  | "HOURS"
  | "DAILY_CAP"
  | "BREAKER"
  | "POOL_BREAKER"
  | "CONTACTS_LIMIT"
  | "DB"
  | "ERROR";

export interface OrderProgressEvent {
  orderId: string;
  status: OrderStatus;
  successCount: number;
  memberCount: number;
  failedCount: number;
  skippedCount: number;
  totalTargets: number;
  waitCode?: string | null;
  waitUntil?: string | null;
  message?: string;
  at: string;
}

/** Order states from which the worker may (re)start processing (pause / cancel apply to these) */
export const RUNNABLE_ORDER_STATUSES: OrderStatus[] = ["PENDING", "QUEUED", "RUNNING"];
/** Runnable plus waiting for its start time — "live" in the panel and for the reconciler */
export const LIVE_ORDER_STATUSES: OrderStatus[] = ["PENDING", "QUEUED", "RUNNING", "SCHEDULED"];
/** Order states that are final */
export const TERMINAL_ORDER_STATUSES: OrderStatus[] = ["COMPLETED", "FAILED", "CANCELLED"];

/** Target statuses that are finished results */
export const DONE_TARGET_STATUSES: InviteResultStatus[] = [
  "SUCCESS",
  "ALREADY_MEMBER",
  "PRIVACY",
  "INVALID",
  "FLOOD",
  "SKIPPED",
  "FAILED",
];

/** Targets counted as "failed" in Order.failedCount */
export const FAILED_TARGET_STATUSES: InviteResultStatus[] = ["PRIVACY", "INVALID", "FLOOD", "FAILED"];

/** done = success + already members + failed + skipped */
export function orderDone(o: { successCount: number; memberCount?: number | null; failedCount: number; skippedCount: number }) {
  return o.successCount + (o.memberCount ?? 0) + o.failedCount + o.skippedCount;
}
