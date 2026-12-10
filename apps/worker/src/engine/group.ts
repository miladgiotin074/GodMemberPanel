import bigInt from "big-integer";
import { isTransientError, tgError } from "@gmp/shared";
import { Api, mtCall, type TelegramClient } from "../lib/teleproto";
import { parseGroupLink, sleep } from "../lib/utils";

export const RPC_TIMEOUT_MS = 30_000;

export type GroupEntity = Api.Channel | Api.Chat;

export interface JoinedGroup {
  entity: GroupEntity;
  /** false when the account was already a member before this call */
  joinedNow: boolean;
}

/** Errors we raise ourselves, carrying an RPC-style code for tgError(). */
export function codeError(code: string, message: string) {
  return Object.assign(new Error(message), { errorMessage: code });
}

/**
 * Can this account add members here? Channels only let admins add, and a group
 * may forbid members from adding people. Returns an error code or null.
 * Admin / creator status is only known for groups the account is inside.
 */
export function inviteBlockReason(entity: GroupEntity): string | null {
  if (entity.creator || entity.adminRights?.inviteUsers) return null;
  if (entity instanceof Api.Channel && entity.broadcast) return "INVITE_ADMIN_ONLY";
  if (entity.defaultBannedRights?.inviteUsers) return "INVITE_ADMIN_ONLY";
  return null;
}

/** Pick the usable group out of a chats list (a migrated basic group points to its supergroup). */
export function pickGroup(chats: Api.TypeChat[] | undefined): GroupEntity | null {
  const list = chats ?? [];
  const channel = list.find((c): c is Api.Channel => c instanceof Api.Channel);
  if (channel) return channel;
  const chat = list.find((c): c is Api.Chat => c instanceof Api.Chat && !c.deactivated);
  if (chat) return chat;
  if (list.some((c) => c instanceof Api.ChannelForbidden || c instanceof Api.ChatForbidden)) {
    throw codeError("CHANNEL_PRIVATE", "The account is banned from this group");
  }
  return null;
}

/** Set once a join request went out: a timeout after that may still have joined. */
type JoinState = { sent: boolean };

async function joinByHash(client: TelegramClient, hash: string, state: JoinState): Promise<JoinedGroup> {
  // Already inside? CheckChatInvite answers without joining (no join action spent)
  const before = await mtCall(client, new Api.messages.CheckChatInvite({ hash }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
  if (before instanceof Api.ChatInviteAlready) {
    const entity = pickGroup([before.chat]);
    if (entity) return { entity, joinedNow: false };
  }
  if (before instanceof Api.ChatInvite && before.requestNeeded) {
    throw codeError("INVITE_REQUEST_SENT", "Joining this group needs admin approval");
  }
  // A channel (not a group): only its admins can add people — don't spend a join on it
  if (before instanceof Api.ChatInvite && before.broadcast && !before.megagroup) {
    throw codeError("INVITE_ADMIN_ONLY", "The link is a channel; only admins can add members");
  }
  try {
    state.sent = true;
    const updates = await mtCall(client, new Api.messages.ImportChatInvite({ hash }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
    const entity = pickGroup((updates as { chats?: Api.TypeChat[] }).chats);
    if (entity) return { entity, joinedNow: true };
  } catch (err) {
    if (tgError(err).code !== "USER_ALREADY_PARTICIPANT") throw err;
  }
  const check = await mtCall(client, new Api.messages.CheckChatInvite({ hash }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
  if (check instanceof Api.ChatInviteAlready || check instanceof Api.ChatInvitePeek) {
    const entity = pickGroup([check.chat]);
    if (entity) return { entity, joinedNow: false };
  }
  throw codeError("JOIN_UNRESOLVED", "Joined but could not resolve the group");
}

async function resolvePublicGroup(client: TelegramClient, username: string): Promise<GroupEntity> {
  const resolved = await mtCall(client, new Api.contacts.ResolveUsername({ username }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
  if (resolved.peer instanceof Api.PeerUser) {
    throw codeError("LINK_INVALID", "The link points to a user, not a group");
  }
  const entity = pickGroup(resolved.chats);
  if (!entity) throw codeError("LINK_INVALID", "Group not found");
  return entity;
}

async function joinByUsername(client: TelegramClient, username: string, state: JoinState): Promise<JoinedGroup> {
  const entity = await resolvePublicGroup(client, username);
  if (entity instanceof Api.Chat) return { entity, joinedNow: false };
  // ResolveUsername tells us whether this account is already inside
  if (!entity.left) return { entity, joinedNow: false };
  // Not a member yet: check before joining whether members may add people at all
  const blocked = inviteBlockReason(entity);
  if (blocked) throw codeError(blocked, "Only admins can add members to this group");
  try {
    state.sent = true;
    const updates = await mtCall(client, new Api.channels.JoinChannel({ channel: entity }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
    return { entity: pickGroup((updates as { chats?: Api.TypeChat[] }).chats) ?? entity, joinedNow: true };
  } catch (err) {
    if (tgError(err).code === "USER_ALREADY_PARTICIPANT") return { entity, joinedNow: false };
    throw err;
  }
}

export async function joinGroup(client: TelegramClient, link: string, state: JoinState = { sent: false }): Promise<JoinedGroup> {
  const parsed = parseGroupLink(link);
  if (parsed.hash) return joinByHash(client, parsed.hash, state);
  if (parsed.username) return joinByUsername(client, parsed.username, state);
  throw codeError("LINK_INVALID", "Invalid group link");
}

/** Was the account possibly put into the group by a join whose answer never came? */
export function joinMaybeDone(err: unknown) {
  return Boolean((err as { joinMaybeDone?: boolean } | null)?.joinMaybeDone);
}

export async function joinWithRetries(client: TelegramClient, link: string, retries: number): Promise<JoinedGroup> {
  // Shared across tries: "already a member" after an unanswered join request means we joined
  const state: JoinState = { sent: false };
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const sentBefore = state.sent;
    try {
      const res = await joinGroup(client, link, state);
      return { ...res, joinedNow: res.joinedNow || sentBefore };
    } catch (err) {
      lastErr = err;
      const transient = isTransientError(tgError(err));
      // Only connection hiccups are worth retrying right away
      if (!transient || attempt === retries) {
        if (state.sent && transient && err && typeof err === "object") {
          (err as { joinMaybeDone?: boolean }).joinMaybeDone = true;
        }
        throw err;
      }
      await sleep(3000 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** The group behind a link if this account is currently a member of it, else null. Never joins. */
export async function findMemberGroup(client: TelegramClient, link: string): Promise<GroupEntity | null> {
  const parsed = parseGroupLink(link);
  if (parsed.hash) {
    const check = await mtCall(client, new Api.messages.CheckChatInvite({ hash: parsed.hash }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
    return check instanceof Api.ChatInviteAlready ? pickGroup([check.chat]) : null;
  }
  if (parsed.username) {
    const entity = await resolvePublicGroup(client, parsed.username);
    if (entity instanceof Api.Channel && entity.left) return null;
    return entity;
  }
  return null;
}

export async function leaveGroup(client: TelegramClient, entity: GroupEntity) {
  if (entity instanceof Api.Chat) {
    await mtCall(client, new Api.messages.DeleteChatUser({ chatId: entity.id, userId: new Api.InputUserSelf() }), {
      timeout: 15_000,
      floodSleepThreshold: 0,
    });
  } else {
    await mtCall(client, new Api.channels.LeaveChannel({ channel: entity }), { timeout: 15_000, floodSleepThreshold: 0 });
  }
}

/**
 * Leave a group by its stored identity (no link needed — the link may have been
 * revoked meanwhile). groupRef = channel:<id> / chat:<id>; a channel also needs
 * this account's access hash.
 */
export async function leaveByRef(client: TelegramClient, groupRef: string, accessHash: string | null) {
  const [type, rawId] = groupRef.split(":");
  if (!rawId) throw codeError("LINK_INVALID", "Unknown group identity");
  const id = bigInt(rawId);
  if (type === "chat") {
    await mtCall(client, new Api.messages.DeleteChatUser({ chatId: id, userId: new Api.InputUserSelf() }), {
      timeout: 15_000,
      floodSleepThreshold: 0,
    });
    return;
  }
  if (!accessHash) throw codeError("NO_ACCESS_HASH", "No stored access hash");
  await mtCall(client, new Api.channels.LeaveChannel({ channel: new Api.InputChannel({ channelId: id, accessHash: bigInt(accessHash) }) }), {
    timeout: 15_000,
    floodSleepThreshold: 0,
  });
}

/** The group with this Telegram id among the account's chats (old rows without an access hash). */
export async function findGroupInDialogs(client: TelegramClient, groupRef: string): Promise<GroupEntity | null> {
  const rawId = groupRef.split(":")[1];
  if (!rawId) return null;
  const dialogs = await client.getDialogs({ limit: 500 });
  for (const d of dialogs) {
    const e = d.entity;
    if ((e instanceof Api.Channel || e instanceof Api.Chat) && e.id.toString() === rawId) return e;
  }
  return null;
}
