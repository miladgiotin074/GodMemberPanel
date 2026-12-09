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
  | "CANCELLED";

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

export interface RateLimitSettings {
  inviteDelayMinMs: number;
  inviteDelayMaxMs: number;
  joinDelayMs: number;
  leaveDelayMs: number;
  accountSwitchDelayMs: number;
  maxInvitesPerAccountPerHour: number;
  maxInvitesPerAccountPerDay: number;
  maxAddsPerAccount24h: number;
  maxJoinsPerAccount24h: number;
  parallelAccountsPerOrder: number;
  leaveAfterOrder: boolean;
  maxConcurrentAccountsGlobal: number;
  maxAccountsPerOrder: number;
  floodSleepThresholdSec: number;
  floodCooldownMultiplier: number;
  peerFloodDisableHours: number;
  maxJoinRetries: number;
}

export interface TelegramApiSettings {
  apiId: number;
  apiHash: string;
}

export interface PanelSettings extends ProxySettings, RateLimitSettings, TelegramApiSettings {
  id: number;
}

export interface OrderProgressEvent {
  orderId: string;
  status: OrderStatus;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  totalTargets: number;
  message?: string;
  at: string;
}

/** Order states from which the worker may (re)start processing */
export const RUNNABLE_ORDER_STATUSES: OrderStatus[] = ["PENDING", "QUEUED", "RUNNING"];
/** Order states that are final */
export const TERMINAL_ORDER_STATUSES: OrderStatus[] = ["COMPLETED", "FAILED", "CANCELLED"];
