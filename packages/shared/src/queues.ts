export interface OrderJobPayload {
  orderId: string;
}

export interface AccountHealthJobPayload {
  accountId: string;
}

/** Make an account leave a group it joined for an order that no longer needs it */
export interface LeaveGroupJobPayload {
  accountId: string;
  orderId: string;
  groupLink: string;
  /** Group identity + this account's access hash, for when the order row is gone (deleted) */
  groupRef?: string | null;
  accessHash?: string | null;
}

export const ACCOUNT_JOB_NAMES = {
  HEALTH: "health-check",
  LEAVE: "leave-group",
} as const;

export const ORDER_JOB_NAME = "process-order";

export interface CollectJobPayload {
  collectionId: string;
}

export const COLLECTION_STATUSES = ["QUEUED", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"] as const;
export type CollectionStatus = (typeof COLLECTION_STATUSES)[number];

/** Order job id prefix used for BullMQ deduplication ("one job chain per order") */
export const orderDedupId = (orderId: string) => `order:${orderId}`;

export type ControlAction = "pause" | "cancel" | "delete" | "edit" | "resume";

export interface OrderControlMessage {
  orderId: string;
  action: ControlAction;
}

export type NotifyEvent =
  | { type: "ORDER_COMPLETED"; orderId: string }
  | { type: "ORDER_FAILED"; orderId: string; reason?: string }
  | { type: "ORDER_STALLED"; orderId: string; hours: number }
  | { type: "BREAKER_TRIPPED"; scope: "order" | "pool"; orderId?: string; until: string; signals: number }
  | { type: "ACCOUNTS_LOST"; accounts: Array<{ id: string; name: string; status: string; reason?: string | null }> }
  | { type: "POOL_LOW"; ready: number; threshold: number }
  | { type: "WORKER_DOWN"; seconds: number }
  | { type: "DAILY_REPORT" }
  | { type: "COLLECTION_DONE"; collectionId: string };
