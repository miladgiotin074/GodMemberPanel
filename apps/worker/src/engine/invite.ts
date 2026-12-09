import bigInt from "big-integer";
import { prisma } from "@gmp/db";
import {
  accountFailureStatus,
  isFatalLinkError,
  isTransientError,
  MT_ACCOUNT_SELECT,
  RUNNABLE_ORDER_STATUSES,
  TG_ERROR_FA,
  tgError,
  type OrderStatus,
  type TgErrorInfo,
} from "@gmp/shared";
import {
  Api,
  closeMtClient,
  connectAccount,
  createMtClient,
  mtCall,
  phoneOf,
  type MtAccount,
  type TelegramClient,
} from "../lib/teleproto";
import { getSettings } from "../lib/settings";
import { logOrder, publishProgress } from "../lib/progress";
import { parseGroupLink, randomBetween, sleep } from "../lib/utils";
import {
  applyFloodWait,
  applyPeerFlood,
  applyRest,
  bumpInviteCounters,
  canAccountInvite,
  TEMPORARY_REASONS,
} from "../lib/rate-limit";
import {
  acquireAccountLock,
  acquireOrderLock,
  releaseAccountLock,
  releaseGlobalSlot,
  releaseOrderLock,
  renewAccountLock,
  renewGlobalSlot,
  renewOrderLock,
  tryAcquireGlobalSlot,
} from "../lib/locks";
import { redis } from "../lib/redis";
import { hasScheduledJob, requeueOrder } from "../lib/queue";
import { attachMoreAccounts, nextAccountAvailableAt } from "../lib/pool";
import { config } from "../config";

type InviteStatus = "SUCCESS" | "ALREADY_MEMBER" | "PRIVACY" | "INVALID" | "FLOOD" | "SKIPPED" | "FAILED";

/** Consecutive unexplained failures before an account is taken off the order run */
const MAX_CONSECUTIVE_UNKNOWN = 4;
/** Consecutive retry rounds without any progress before the order gives up */
const MAX_IDLE_RETRIES = 24;
const CONNECT_TIMEOUT_MS = 45_000;
/** Per-RPC deadline (teleproto adds the allowed flood sleep on top) */
const RPC_TIMEOUT_MS = 30_000;
/** Contact import limit hit → rest the account this long */
const CONTACT_LIMIT_REST_SEC = 6 * 3600;

/** Problems no other account can work around — the whole order stops. */
class OrderStop extends Error {
  constructor(
    public reason: "link" | "full" | "config" | "stopped",
    message: string,
  ) {
    super(message);
  }
}

/** Errors we raise ourselves, carrying an RPC-style code for tgError(). */
function codeError(code: string, message: string) {
  return Object.assign(new Error(message), { errorMessage: code });
}

const CONFIG_ERRORS = new Set(["API_CREDENTIALS", "PROXY_NOT_CONFIGURED", "API_ID_INVALID", "API_ID_PUBLISHED_FLOOD"]);

function faReason(info: TgErrorInfo) {
  return TG_ERROR_FA[info.code] ? `${TG_ERROR_FA[info.code]} (${info.code})` : info.code;
}

function label(account: { phone: string | null; username: string | null; id: string }) {
  return account.phone || (account.username ? `@${account.username}` : account.id.slice(0, 8));
}

async function orderStatus(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  return order?.status as OrderStatus | undefined;
}

async function shouldStop(orderId: string) {
  const status = await orderStatus(orderId);
  return !status || !RUNNABLE_ORDER_STATUSES.includes(status);
}

/** Atomically claim the next PENDING target (safe for parallel account workers) */
async function claimNextTarget(orderId: string) {
  const rows = await prisma.$queryRaw<Array<{ id: string; value: string; kind: "USERNAME" | "PHONE" }>>`
    UPDATE "OrderTarget" SET "status" = 'CLAIMED'
    WHERE "id" = (
      SELECT "id" FROM "OrderTarget"
      WHERE "orderId" = ${orderId} AND "status" = 'PENDING'
      ORDER BY "createdAt" ASC, "id" ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id", "value", "kind"`;
  return rows[0] ?? null;
}

async function releaseClaim(targetId: string) {
  await prisma.orderTarget.updateMany({
    where: { id: targetId, status: "CLAIMED" },
    data: { status: "PENDING" },
  });
}

// ─── Group ───────────────────────────────────────────────────────────────────

type GroupEntity = Api.Channel | Api.Chat;

interface JoinedGroup {
  entity: GroupEntity;
  /** false when the account was already a member — then we must not leave afterwards */
  joinedNow: boolean;
}

/** Pick the usable group out of a chats list (a migrated basic group points to its supergroup). */
function pickGroup(chats: Api.TypeChat[] | undefined): GroupEntity | null {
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

async function joinByHash(client: TelegramClient, hash: string): Promise<JoinedGroup> {
  try {
    const updates = await mtCall(client, new Api.messages.ImportChatInvite({ hash }), { timeout: RPC_TIMEOUT_MS });
    const entity = pickGroup((updates as { chats?: Api.TypeChat[] }).chats);
    if (entity) return { entity, joinedNow: true };
  } catch (err) {
    if (tgError(err).code !== "USER_ALREADY_PARTICIPANT") throw err;
  }
  // Already a member (or the join response had no chat): ask what the link points to
  const check = await mtCall(client, new Api.messages.CheckChatInvite({ hash }), { timeout: RPC_TIMEOUT_MS });
  if (check instanceof Api.ChatInviteAlready || check instanceof Api.ChatInvitePeek) {
    const entity = pickGroup([check.chat]);
    if (entity) return { entity, joinedNow: false };
  }
  throw codeError("JOIN_UNRESOLVED", "Joined but could not resolve the group");
}

async function joinByUsername(client: TelegramClient, username: string): Promise<JoinedGroup> {
  const resolved = await mtCall(client, new Api.contacts.ResolveUsername({ username }), { timeout: RPC_TIMEOUT_MS });
  if (resolved.peer instanceof Api.PeerUser) {
    throw codeError("LINK_INVALID", "The link points to a user, not a group");
  }
  const entity = pickGroup(resolved.chats);
  if (!entity) throw codeError("LINK_INVALID", "Group not found");
  if (entity instanceof Api.Chat) return { entity, joinedNow: false };
  // ResolveUsername tells us whether this account is already inside
  if (!entity.left) return { entity, joinedNow: false };
  try {
    const updates = await mtCall(client, new Api.channels.JoinChannel({ channel: entity }), { timeout: RPC_TIMEOUT_MS });
    return { entity: pickGroup((updates as { chats?: Api.TypeChat[] }).chats) ?? entity, joinedNow: true };
  } catch (err) {
    if (tgError(err).code === "USER_ALREADY_PARTICIPANT") return { entity, joinedNow: false };
    throw err;
  }
}

async function joinGroup(client: TelegramClient, link: string): Promise<JoinedGroup> {
  const parsed = parseGroupLink(link);
  if (parsed.hash) return joinByHash(client, parsed.hash);
  if (parsed.username) return joinByUsername(client, parsed.username);
  throw codeError("LINK_INVALID", "Invalid group link");
}

async function joinWithRetries(client: TelegramClient, link: string, retries: number) {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await joinGroup(client, link);
    } catch (err) {
      lastErr = err;
      // Only connection hiccups are worth retrying right away
      if (!isTransientError(tgError(err)) || attempt === retries) throw err;
      await sleep(3000 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function leaveGroup(client: TelegramClient, entity: GroupEntity) {
  try {
    if (entity instanceof Api.Chat) {
      await mtCall(
        client,
        new Api.messages.DeleteChatUser({ chatId: entity.id, userId: new Api.InputUserSelf() }),
        { timeout: 15_000, floodSleepThreshold: 0 },
      );
    } else {
      await mtCall(client, new Api.channels.LeaveChannel({ channel: entity }), { timeout: 15_000, floodSleepThreshold: 0 });
    }
  } catch {
    /* best effort */
  }
}

// ─── Targets ─────────────────────────────────────────────────────────────────

type Resolved =
  | { kind: "user"; user: Api.User; contactImported: boolean }
  | { kind: "missing"; code: string; message: string }
  | { kind: "contact_limit" };

async function resolveTarget(client: TelegramClient, value: string, kind: "USERNAME" | "PHONE"): Promise<Resolved> {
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
      { timeout: RPC_TIMEOUT_MS },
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

async function forgetContact(client: TelegramClient, user: Api.User) {
  try {
    await mtCall(client, new Api.contacts.DeleteContacts({ id: [user] }), { timeout: 15_000, floodSleepThreshold: 0 });
  } catch {
    /* keeping the contact is harmless */
  }
}

// ─── Invite ──────────────────────────────────────────────────────────────────

type InviteOutcome = {
  status:
    | InviteStatus
    | "ACCOUNT_FLOOD"
    | "ACCOUNT_PEER_FLOOD"
    | "ACCOUNT_NO_RIGHTS"
    | "ACCOUNT_DEAD"
    | "CONTACT_LIMIT"
    | "GROUP_FULL"
    | "TRANSIENT";
  errorCode?: string;
  errorMessage?: string;
  seconds?: number;
};

const INVALID_TARGET_CODES = new Set([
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

function classifyInviteError(err: unknown): InviteOutcome {
  const info = tgError(err);
  if (accountFailureStatus(info)) return { status: "ACCOUNT_DEAD", errorCode: info.code, errorMessage: info.message };
  if (info.code === "FLOOD_WAIT" || info.code === "SLOWMODE_WAIT") {
    return { status: "ACCOUNT_FLOOD", errorCode: "FLOOD_WAIT", seconds: info.seconds ?? 60, errorMessage: info.message };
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

async function inviteUser(
  client: TelegramClient,
  entity: GroupEntity,
  user: Api.User,
  floodSleep: number,
): Promise<InviteOutcome> {
  try {
    const request =
      entity instanceof Api.Chat
        ? new Api.messages.AddChatUser({ chatId: entity.id, userId: user, fwdLimit: 0 })
        : new Api.channels.InviteToChannel({ channel: entity, users: [user] });
    const result = await mtCall(client, request, { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: floodSleep });

    // Since layer 166 Telegram reports privacy-restricted users here instead of throwing.
    const missing = result instanceof Api.messages.InvitedUsers ? result.missingInvitees[0] : undefined;
    if (missing) {
      return {
        status: "PRIVACY",
        errorCode: missing.premiumWouldAllowInvite ? "PREMIUM_REQUIRED" : "USER_PRIVACY_RESTRICTED",
        errorMessage: missing.premiumWouldAllowInvite
          ? "Only Telegram Premium users can add this user"
          : "User privacy settings do not allow being added",
      };
    }
    // A supergroup answers an invite of an existing member with an empty update list.
    const updates = result instanceof Api.messages.InvitedUsers ? result.updates : result;
    if (updates instanceof Api.Updates && updates.updates.length === 0) {
      return { status: "ALREADY_MEMBER", errorCode: "ALREADY_IN_GROUP" };
    }
    return { status: "SUCCESS" };
  } catch (err) {
    return classifyInviteError(err);
  }
}

async function recordInvite(opts: {
  orderId: string;
  targetId: string;
  accountId: string;
  status: InviteStatus;
  errorCode?: string;
  errorMessage?: string;
}) {
  const counter =
    opts.status === "SUCCESS" || opts.status === "ALREADY_MEMBER"
      ? { successCount: { increment: 1 } }
      : opts.status === "SKIPPED"
        ? { skippedCount: { increment: 1 } }
        : { failedCount: { increment: 1 } };
  await prisma.$transaction([
    prisma.inviteResult.create({
      data: {
        orderId: opts.orderId,
        targetId: opts.targetId,
        accountId: opts.accountId,
        status: opts.status,
        errorCode: opts.errorCode,
        errorMessage: opts.errorMessage?.slice(0, 500),
      },
    }),
    prisma.orderTarget.update({ where: { id: opts.targetId }, data: { status: opts.status } }),
    prisma.order.update({ where: { id: opts.orderId }, data: counter }),
  ]);
  await publishProgress(opts.orderId);
}

// ─── Account worker ──────────────────────────────────────────────────────────

type OrderAccountRow = {
  id: string;
  account: MtAccount & {
    id: string;
    phone: string | null;
    username: string | null;
    status: string;
  };
};

async function markOrderAccount(oaId: string, data: { skipped?: boolean; skipReason?: string | null }) {
  await prisma.orderAccount.update({ where: { id: oaId }, data }).catch(() => undefined);
}

/** Skip for this run only (quota, flood wait…) or permanently for this order (no rights, dead…) */
async function skipAccount(oaId: string, reason: string) {
  const temporary = TEMPORARY_REASONS.has(reason);
  await markOrderAccount(oaId, { skipped: !temporary, skipReason: reason.slice(0, 200) });
}

async function markAccountFailed(accountId: string, status: "DEAD_SESSION" | "BANNED", info: TgErrorInfo) {
  await prisma.account.update({
    where: { id: accountId },
    data: { status, statusReason: `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500) },
  });
}

interface RoundStats {
  processed: number;
  /** accounts that could not reach Telegram (proxy / network) */
  networkFailures: number;
}

/** Returns how many targets this account processed */
async function runAccountWorker(opts: {
  orderId: string;
  groupLink: string;
  oa: OrderAccountRow;
  stats: RoundStats;
}): Promise<number> {
  const { orderId, groupLink, oa, stats } = opts;
  const account = oa.account;
  const name = label(account);
  const settings = await getSettings();

  const pre = await canAccountInvite(account.id);
  if (!pre.ok) {
    await skipAccount(oa.id, pre.reason || "unavailable");
    return 0;
  }

  const lockToken = await acquireAccountLock(redis, account.id);
  if (!lockToken) {
    await skipAccount(oa.id, "BUSY");
    return 0;
  }

  const slot = await tryAcquireGlobalSlot(redis, settings.maxConcurrentAccountsGlobal);
  if (!slot) {
    await releaseAccountLock(redis, account.id, lockToken);
    return 0;
  }

  const renewTimer = setInterval(() => {
    void renewAccountLock(redis, account.id, lockToken).catch(() => undefined);
    void renewGlobalSlot(redis, slot).catch(() => undefined);
  }, 30_000);

  let client: TelegramClient | null = null;
  let group: JoinedGroup | null = null;
  let processed = 0;
  try {
    // ── connect + prove the login
    try {
      client = await createMtClient(account);
      const me = await connectAccount(client, CONNECT_TIMEOUT_MS);
      await prisma.account.update({
        where: { id: account.id },
        data: {
          telegramUserId: String(me.id),
          ...(me.username ? { username: me.username } : {}),
          ...(phoneOf(me) ? { phone: phoneOf(me) } : {}),
          lastHealthAt: new Date(),
        },
      });
    } catch (err) {
      const info = tgError(err);
      if (CONFIG_ERRORS.has(info.code)) throw new OrderStop("config", `${info.code}: ${info.message}`);
      const dead = accountFailureStatus(info);
      if (dead) {
        await markAccountFailed(account.id, dead, info);
        await skipAccount(oa.id, dead);
        await logOrder(orderId, `${name} قابل استفاده نیست — ${faReason(info)}`, "warn");
      } else {
        stats.networkFailures++;
        await skipAccount(oa.id, "NETWORK");
        await logOrder(orderId, `اتصال ${name} برقرار نشد: ${info.message}`.slice(0, 400), "warn");
      }
      return 0;
    }

    // ── join the group
    await sleep(settings.joinDelayMs);
    try {
      group = await joinWithRetries(client, groupLink, settings.maxJoinRetries);
    } catch (err) {
      const info = tgError(err);
      if (isFatalLinkError(info)) throw new OrderStop("link", faReason(info));
      if (info.code === "USERS_TOO_MUCH") throw new OrderStop("full", faReason(info));
      const dead = accountFailureStatus(info);
      if (dead) {
        await markAccountFailed(account.id, dead, info);
        await skipAccount(oa.id, dead);
      } else if (info.code === "FLOOD_WAIT") {
        await applyFloodWait(account.id, info.seconds ?? 60);
        await skipAccount(oa.id, "FLOOD_WAIT");
      } else if (info.code === "PEER_FLOOD" || info.code === "USER_RESTRICTED") {
        await applyPeerFlood(account.id);
        await skipAccount(oa.id, "COOLING");
      } else if (isTransientError(info)) {
        stats.networkFailures++;
        await skipAccount(oa.id, "NETWORK");
      } else {
        // CHANNELS_TOO_MUCH, CHANNEL_PRIVATE (banned in the group)… — not this order
        await skipAccount(oa.id, `JOIN_FAILED: ${info.code}`);
      }
      await logOrder(orderId, `عضویت ${name} در گروه ناموفق بود — ${faReason(info)}`, "warn");
      return 0;
    }

    await prisma.orderAccount.update({ where: { id: oa.id }, data: { joinedAt: new Date(), skipReason: null } });
    const entity = group.entity;
    await prisma.order.update({
      where: { id: orderId },
      data: { groupTitle: entity.title, groupId: String(entity.id) },
    });

    // ── invite loop
    const floodSleep = Math.min(settings.floodSleepThresholdSec, 60);
    let unknownStreak = 0;
    while (!(await shouldStop(orderId))) {
      const quota = await canAccountInvite(account.id);
      if (!quota.ok) {
        await skipAccount(oa.id, quota.reason || "unavailable");
        if (quota.reason === "HOUR_LIMIT" || quota.reason === "DAY_LIMIT") {
          await logOrder(orderId, `سقف دعوت ${name} پر شد (${quota.reason === "HOUR_LIMIT" ? "ساعتی" : "روزانه"})`);
        }
        break;
      }

      const target = await claimNextTarget(orderId);
      if (!target) break;

      let outcome: InviteOutcome;
      let contactUser: Api.User | null = null;
      try {
        const resolved = await resolveTarget(client, target.value, target.kind);
        if (resolved.kind === "user") {
          if (resolved.contactImported) contactUser = resolved.user;
          outcome = await inviteUser(client, entity, resolved.user, floodSleep);
        } else if (resolved.kind === "contact_limit") {
          outcome = { status: "CONTACT_LIMIT", errorCode: "CONTACT_LIMIT" };
        } else {
          outcome = { status: "INVALID", errorCode: resolved.code, errorMessage: resolved.message };
        }
      } catch (err) {
        outcome = classifyInviteError(err);
      }
      if (contactUser) await forgetContact(client, contactUser);

      switch (outcome.status) {
        case "ACCOUNT_FLOOD": {
          await releaseClaim(target.id);
          const until = await applyFloodWait(account.id, outcome.seconds ?? 60);
          await skipAccount(oa.id, "FLOOD_WAIT");
          await logOrder(
            orderId,
            `${name} فلود شد (${outcome.seconds ?? "?"} ثانیه) — تا ${until.toLocaleTimeString("fa-IR")} استراحت`,
            "warn",
          );
          return processed;
        }
        case "ACCOUNT_PEER_FLOOD":
          await releaseClaim(target.id);
          await applyPeerFlood(account.id);
          await skipAccount(oa.id, "COOLING");
          await logOrder(orderId, `${name} محدودیت اسپم گرفت (${outcome.errorCode}) — موقتاً کنار گذاشته شد`, "warn");
          return processed;
        case "CONTACT_LIMIT": {
          await releaseClaim(target.id);
          await applyRest(account.id, CONTACT_LIMIT_REST_SEC, "CONTACT_LIMIT: سقف افزودن مخاطب (شماره) پر شد");
          await skipAccount(oa.id, "CONTACT_LIMIT");
          await logOrder(orderId, `${name} به سقف افزودن شماره رسید — چند ساعت استراحت`, "warn");
          return processed;
        }
        case "ACCOUNT_NO_RIGHTS":
          await releaseClaim(target.id);
          await skipAccount(oa.id, `NO_INVITE_RIGHTS: ${outcome.errorCode}`);
          await logOrder(
            orderId,
            `${name} اجازه دعوت در این گروه را ندارد — ${TG_ERROR_FA[outcome.errorCode ?? ""] ?? outcome.errorCode}`,
            "warn",
          );
          return processed;
        case "GROUP_FULL":
          await releaseClaim(target.id);
          throw new OrderStop("full", TG_ERROR_FA.USERS_TOO_MUCH);
        case "ACCOUNT_DEAD":
          await releaseClaim(target.id);
          throw codeError(outcome.errorCode || "SESSION_DEAD", outcome.errorMessage || "dead");
        case "TRANSIENT":
          // The request may still have reached Telegram; retrying later is safe (→ already member)
          await releaseClaim(target.id);
          await logOrder(orderId, `قطعی ارتباط ${name}: ${outcome.errorMessage}`.slice(0, 400), "warn");
          return processed;
        default:
          break;
      }

      if (outcome.status === "FAILED") {
        unknownStreak++;
        if (unknownStreak >= MAX_CONSECUTIVE_UNKNOWN) {
          // Something is wrong with this account/connection — don't burn more targets
          await releaseClaim(target.id);
          await logOrder(orderId, `${name}: ${unknownStreak} خطای پیاپی (${outcome.errorCode}) — اکانت متوقف شد`, "warn");
          return processed;
        }
      } else {
        unknownStreak = 0;
      }

      const finalStatus = outcome.status as InviteStatus;
      await recordInvite({
        orderId,
        targetId: target.id,
        accountId: account.id,
        status: finalStatus,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
      });
      await bumpInviteCounters(account.id, finalStatus === "SUCCESS" || finalStatus === "ALREADY_MEMBER");
      await prisma.orderAccount.update({ where: { id: oa.id }, data: { inviteCount: { increment: 1 } } });
      processed++;

      await sleep(randomBetween(settings.inviteDelayMinMs, settings.inviteDelayMaxMs));
    }

    return processed;
  } catch (err) {
    if (err instanceof OrderStop) throw err;
    const info = tgError(err);
    const dead = accountFailureStatus(info);
    if (dead) {
      await markAccountFailed(account.id, dead, info);
      await skipAccount(oa.id, dead);
      await logOrder(orderId, `${name} از دسترس خارج شد — ${faReason(info)}`, "error");
    } else {
      await logOrder(orderId, `خطای اکانت ${name}: ${info.code} ${info.message}`.slice(0, 500), "error");
    }
    return processed;
  } finally {
    clearInterval(renewTimer);
    if (client) {
      // Leave only groups this run joined — never a group the account was already in (it may be an admin there)
      if (group?.joinedNow) {
        await sleep(settings.leaveDelayMs);
        await leaveGroup(client, group.entity);
        await prisma.orderAccount.update({ where: { id: oa.id }, data: { leftAt: new Date() } }).catch(() => undefined);
      }
      await closeMtClient(client);
    }
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    if (processed > 0) await logOrder(orderId, `${name} کارش تمام شد (${processed} مورد)`);
    stats.processed += processed;
    await sleep(settings.accountSwitchDelayMs);
  }
}

/** Run account workers with bounded parallelism; stops early on OrderStop */
async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  let stop: unknown = null;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (queue.length && !stop) {
      const item = queue.shift();
      if (!item) break;
      try {
        await fn(item);
      } catch (err) {
        stop = err;
      }
    }
  });
  await Promise.all(runners);
  if (stop) throw stop;
}

export async function processOrder(orderId: string, jobId?: string) {
  const initial = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!initial) return;
  // A delayed retry must not wake up a paused / cancelled / finished order
  if (!RUNNABLE_ORDER_STATUSES.includes(initial.status as OrderStatus)) return;

  const lockToken = await acquireOrderLock(redis, orderId);
  if (!lockToken) {
    // Another job is processing this order right now (e.g. pause → resume race).
    if (!(await hasScheduledJob(orderId, jobId))) await requeueOrder(orderId, 20_000);
    return;
  }
  const lockTimer = setInterval(() => void renewOrderLock(redis, orderId, lockToken).catch(() => undefined), 45_000);

  try {
    await runOrder(orderId);
  } finally {
    clearInterval(lockTimer);
    await releaseOrderLock(redis, orderId, lockToken).catch(() => undefined);
  }
}

const STOP_MESSAGES: Record<OrderStop["reason"], string> = {
  link: "لینک گروه قابل استفاده نیست",
  full: "ظرفیت گروه پر است",
  config: "تنظیمات اتصال تلگرام (api_id / پروکسی) کامل یا معتبر نیست",
  stopped: "سفارش متوقف شد",
};

async function runOrder(orderId: string) {
  const settings = await getSettings();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      accounts: {
        where: { skipped: false },
        include: {
          account: { select: { id: true, phone: true, username: true, status: true, ...MT_ACCOUNT_SELECT } },
        },
        orderBy: { assignedAt: "asc" },
      },
    },
  });
  if (!order || !RUNNABLE_ORDER_STATUSES.includes(order.status as OrderStatus)) return;

  // We hold the order lock, so any CLAIMED target is a leftover from a crash
  await prisma.orderTarget.updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING" } });

  const pendingCount = await prisma.orderTarget.count({ where: { orderId, status: "PENDING" } });
  if (!pendingCount) {
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "COMPLETED", finishedAt: new Date(), errorMessage: null },
    });
    await logOrder(orderId, "هدفی باقی نمانده — سفارش تمام شد");
    return;
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: "RUNNING", startedAt: order.startedAt ?? new Date(), errorMessage: null },
  });
  await logOrder(orderId, `اجرا شروع شد — ${pendingCount} هدف در انتظار`);

  const accountSlots = order.accounts.filter(
    (oa) => !["DEAD_SESSION", "BANNED", "DISABLED"].includes(oa.account.status),
  ) as OrderAccountRow[];
  const parallel = Math.max(1, Math.min(config.accountsPerOrder, settings.maxConcurrentAccountsGlobal, accountSlots.length));

  const stats: RoundStats = { processed: 0, networkFailures: 0 };
  try {
    await mapPool(accountSlots, parallel, async (oa) => {
      if (await shouldStop(orderId)) return;
      await runAccountWorker({ orderId, groupLink: order.groupLink, oa, stats });
    });
  } catch (err) {
    if (err instanceof OrderStop) {
      const text = `${STOP_MESSAGES[err.reason]} — ${err.message}`.slice(0, 1000);
      await prisma.order.update({
        where: { id: orderId },
        data: { status: "FAILED", finishedAt: new Date(), errorMessage: text },
      });
      await prisma.orderTarget.updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING" } });
      await logOrder(orderId, text, "error");
      return;
    }
    throw err;
  }
  const processed = stats.processed;

  const latest = await prisma.order.findUnique({ where: { id: orderId } });
  if (!latest) return;
  if (!RUNNABLE_ORDER_STATUSES.includes(latest.status as OrderStatus)) {
    await publishProgress(orderId);
    return;
  }

  const remaining = await prisma.orderTarget.count({ where: { orderId, status: "PENDING" } });
  if (remaining === 0) {
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "COMPLETED", finishedAt: new Date(), errorMessage: null, retryCount: 0 },
    });
    await logOrder(orderId, "سفارش با موفقیت تمام شد ✅");
    return;
  }

  const networkDown = processed === 0 && stats.networkFailures > 0;

  // Only rounds without any progress count toward giving up
  const idleRetries = processed > 0 ? 0 : (latest.retryCount || 0) + 1;
  if (idleRetries > MAX_IDLE_RETRIES) {
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        errorMessage: networkDown
          ? `${remaining} هدف باقی ماند — اتصال به تلگرام برقرار نشد (پروکسی را بررسی کنید)`
          : `${remaining} هدف باقی ماند — اکانت آزادی پیدا نشد`,
      },
    });
    await logOrder(orderId, `بعد از ${MAX_IDLE_RETRIES} تلاش بدون پیشرفت متوقف شد`, "error");
    return;
  }

  const usable = order.maxAccounts || settings.maxAccountsPerOrder;
  const added = networkDown ? 0 : await attachMoreAccounts(orderId, Math.max(1, Math.min(10, usable)));
  let delayMs: number;
  if (added > 0 || processed > 0) {
    delayMs = 5_000;
  } else if (networkDown) {
    // Back off gently while the proxy / network is down: 1, 2, 4 … up to 15 minutes
    delayMs = Math.min(60_000 * 2 ** Math.min(idleRetries - 1, 4), 15 * 60_000);
  } else {
    const next = await nextAccountAvailableAt();
    delayMs = next ? Math.min(Math.max(next.getTime() - Date.now() + 5_000, 60_000), 30 * 60_000) : 5 * 60_000;
  }

  const waitText = networkDown ? "اتصال به تلگرام برقرار نشد (پروکسی؟)" : `${remaining} هدف در انتظار اکانت آزاد`;
  await prisma.order.update({
    where: { id: orderId },
    data: { status: "QUEUED", retryCount: idleRetries, errorMessage: waitText },
  });
  await logOrder(
    orderId,
    added > 0
      ? `${added} اکانت جدید اضافه شد — ادامه کار`
      : `${networkDown ? waitText : `${remaining} هدف باقی‌مانده`} — ادامه حدود ${Math.round(delayMs / 60_000) || 1} دقیقه دیگر`,
    "warn",
  );
  await requeueOrder(orderId, delayMs);
}
