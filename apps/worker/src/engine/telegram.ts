/**
 * Telegram requests of an account turn: resolve a target, invite it, classify
 * the answer. Every request runs with floodSleepThreshold 0 — the turn decides
 * itself how to wait (interruptibly), so a pause or a shutdown is never stuck
 * behind a flood sleep inside a request.
 */
import bigInt from "big-integer";
import { accountFailureStatus, isTransientError, tgError } from "@gmp/shared";
import { Api, mtCall, type TelegramClient } from "../lib/teleproto";
import { RPC_TIMEOUT_MS, type GroupEntity } from "./group";

export type Resolved =
  | { kind: "user"; user: Api.User; contactImported: boolean }
  | { kind: "missing"; code: string; message: string }
  | { kind: "contact_limit" };

export async function resolveTarget(client: TelegramClient, value: string, kind: "USERNAME" | "PHONE"): Promise<Resolved> {
  if (kind === "PHONE") {
    const phone = value.replace(/[^\d+]/g, "");
    const result = await mtCall(
      client,
      new Api.contacts.ImportContacts({
        contacts: [
          new Api.InputPhoneContact({
            clientId: bigInt(Date.now()).multiply(1000).add(Math.floor(Math.random() * 1000)),
            phone,
            firstName: "U",
            lastName: phone.slice(-4),
          }),
        ],
      }),
      { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 },
    );
    const user = result.users.find((u: Api.TypeUser): u is Api.User => u instanceof Api.User);
    if (user) return { kind: "user", user, contactImported: true };
    // retryContacts = Telegram refused to import right now (contact import limit)
    if (result.retryContacts.length) return { kind: "contact_limit" };
    return { kind: "missing", code: "PHONE_NOT_ON_TELEGRAM", message: "No Telegram account (or hidden by privacy) for this number" };
  }

  try {
    const resolved = await mtCall(client, new Api.contacts.ResolveUsername({ username: value.replace(/^@/, "") }), {
      timeout: RPC_TIMEOUT_MS,
      floodSleepThreshold: 0,
    });
    if (!(resolved.peer instanceof Api.PeerUser)) {
      return { kind: "missing", code: "NOT_A_USER", message: "The username belongs to a group or channel" };
    }
    const userId = resolved.peer.userId;
    const user = resolved.users.find((u: Api.TypeUser): u is Api.User => u instanceof Api.User && u.id.equals(userId));
    if (!user) return { kind: "missing", code: "USERNAME_NOT_FOUND", message: "Could not resolve user" };
    if (user.bot) return { kind: "missing", code: "USER_BOT", message: "Bots cannot be invited" };
    if (user.deleted) return { kind: "missing", code: "USER_DELETED", message: "Deleted account" };
    return { kind: "user", user, contactImported: false };
  } catch (err) {
    const info = tgError(err);
    if (["USERNAME_NOT_OCCUPIED", "USERNAME_INVALID"].includes(info.code)) {
      return { kind: "missing", code: info.code, message: info.message };
    }
    throw err;
  }
}

export async function forgetContact(client: TelegramClient, user: Api.User) {
  try {
    await mtCall(client, new Api.contacts.DeleteContacts({ id: [user] }), { timeout: 15_000, floodSleepThreshold: 0 });
  } catch {
    /* keeping the contact is harmless */
  }
}

export type OutcomeStatus =
  | "SUCCESS"
  | "ALREADY_MEMBER"
  | "PRIVACY"
  | "INVALID"
  | "FAILED"
  | "ACCOUNT_FLOOD"
  | "ACCOUNT_PEER_FLOOD"
  | "ACCOUNT_NO_RIGHTS"
  | "ACCOUNT_DEAD"
  | "CONTACT_LIMIT"
  | "GROUP_FULL"
  | "TRANSIENT";

export type InviteOutcome = {
  status: OutcomeStatus;
  errorCode?: string;
  errorMessage?: string;
  seconds?: number;
  /** the invite request itself reached Telegram (counts toward the invite limits) */
  sent?: boolean;
};

export const INVALID_TARGET_CODES = new Set([
  "USER_ID_INVALID",
  "USER_BOT",
  "BOT_GROUPS_BLOCKED",
  "USER_CHANNELS_TOO_MUCH",
  "USER_BLOCKED",
  "USER_KICKED",
  "INPUT_USER_DEACTIVATED",
  "USER_DELETED",
  "USERNAME_NOT_OCCUPIED",
  "USERNAME_INVALID",
  "PEER_ID_INVALID",
  "PHONE_NUMBER_INVALID",
  "CHAT_MEMBER_ADD_FAILED",
]);

const NO_RIGHTS_CODES = new Set([
  "CHAT_ADMIN_REQUIRED",
  "INVITE_FORBIDDEN",
  "USER_BANNED_IN_CHANNEL",
  "CHAT_WRITE_FORBIDDEN",
  "CHAT_FORBIDDEN",
  "CHANNEL_PRIVATE",
  "USER_NOT_PARTICIPANT",
  "RIGHT_FORBIDDEN",
]);

export function classifyInviteError(err: unknown): InviteOutcome {
  const info = tgError(err);
  if (accountFailureStatus(info)) return { status: "ACCOUNT_DEAD", errorCode: info.code, errorMessage: info.message };
  if (info.code === "FLOOD_WAIT" || info.code === "SLOWMODE_WAIT") {
    return { status: "ACCOUNT_FLOOD", errorCode: info.code, seconds: info.seconds ?? 60, errorMessage: info.message };
  }
  if (info.code === "PEER_FLOOD" || info.code === "USER_RESTRICTED") {
    return { status: "ACCOUNT_PEER_FLOOD", errorCode: info.code, errorMessage: info.message };
  }
  if (info.code === "USERS_TOO_MUCH") return { status: "GROUP_FULL", errorCode: info.code, errorMessage: info.message };
  if (info.code === "USER_PRIVACY_RESTRICTED" || info.code === "USER_NOT_MUTUAL_CONTACT") {
    return { status: "PRIVACY", errorCode: info.code, errorMessage: info.message };
  }
  if (info.code === "USER_ALREADY_PARTICIPANT") return { status: "ALREADY_MEMBER", errorCode: info.code };
  if (INVALID_TARGET_CODES.has(info.code)) return { status: "INVALID", errorCode: info.code, errorMessage: info.message };
  if (NO_RIGHTS_CODES.has(info.code)) return { status: "ACCOUNT_NO_RIGHTS", errorCode: info.code, errorMessage: info.message };
  if (isTransientError(info)) return { status: "TRANSIENT", errorCode: info.code, errorMessage: info.message };
  return { status: "FAILED", errorCode: info.code, errorMessage: info.message };
}

export async function inviteUser(client: TelegramClient, entity: GroupEntity, user: Api.User): Promise<InviteOutcome> {
  try {
    const request =
      entity instanceof Api.Chat
        ? new Api.messages.AddChatUser({ chatId: entity.id, userId: user, fwdLimit: 0 })
        : new Api.channels.InviteToChannel({ channel: entity, users: [user] });
    const result = await mtCall(client, request, { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });

    // Since layer 166 Telegram reports privacy-restricted users here instead of throwing.
    const missing = result instanceof Api.messages.InvitedUsers ? result.missingInvitees[0] : undefined;
    if (missing) {
      return {
        status: "PRIVACY",
        sent: true,
        errorCode: missing.premiumWouldAllowInvite ? "PREMIUM_REQUIRED" : "USER_PRIVACY_RESTRICTED",
        errorMessage: missing.premiumWouldAllowInvite
          ? "Only Telegram Premium users can add this user"
          : "User privacy settings do not allow being added",
      };
    }
    // A supergroup answers an invite of an existing member with an empty update list.
    const updates = result instanceof Api.messages.InvitedUsers ? result.updates : result;
    if (updates instanceof Api.Updates && updates.updates.length === 0) {
      return { status: "ALREADY_MEMBER", sent: true, errorCode: "ALREADY_IN_GROUP" };
    }
    return { status: "SUCCESS", sent: true };
  } catch (err) {
    const outcome = classifyInviteError(err);
    // Telegram answered with an error → the request did reach it (timeouts are unknown, don't count)
    return { ...outcome, sent: outcome.status !== "TRANSIENT" };
  }
}

/** Telegram identity of a group: memory key across links, and the id a leave job needs. */
export function groupRefOf(entity: GroupEntity) {
  return entity instanceof Api.Chat ? `chat:${entity.id.toString()}` : `channel:${entity.id.toString()}`;
}

export function accessHashOf(entity: GroupEntity) {
  return entity instanceof Api.Channel && entity.accessHash ? entity.accessHash.toString() : null;
}
