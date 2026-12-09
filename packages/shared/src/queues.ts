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
}

export const ACCOUNT_JOB_NAMES = {
  HEALTH: "health-check",
  LEAVE: "leave-group",
} as const;
