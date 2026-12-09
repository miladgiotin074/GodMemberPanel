import bigInt from "big-integer";
import { getUsage, perAccountCapacity, prisma, quotaBlock, remainingInvites } from "@gmp/db";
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
import { randomBetween, sleep } from "../lib/utils";
import {
  applyFloodWait,
  applyPeerFlood,
  applyRest,
  canAccountInvite,
  QUOTA_FA,
  recordContactImport,
  recordInviteSent,
  recordJoin,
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
import { hasScheduledJob, requeueOrder, scheduleGroupLeave } from "../lib/queue";
import { attachMoreAccounts, hasUsableAccounts, nextAccountAvailableAt } from "../lib/pool";
import {
  codeError,
  inviteBlockReason,
  joinMaybeDone,
  joinWithRetries,
  leaveGroup,
  RPC_TIMEOUT_MS,
  type GroupEntity,
  type JoinedGroup,
} from "./group";

type InviteStatus = "SUCCESS" | "ALREADY_MEMBER" | "PRIVACY" | "INVALID" | "FLOOD" | "SKIPPED" | "FAILED";
type Settings = Awaited<ReturnType<typeof getSettings>>;

/** Consecutive failures without a result (timeouts, unknown errors) before an account stops */
const MAX_ACCOUNT_STREAK = 3;
/** Tries without a result before a target is given up as FAILED */
const MAX_TARGET_ATTEMPTS = 4;
/** Different accounts told "admins only" before the whole order stops */
const ADMIN_ONLY_ACCOUNTS_TO_STOP = 2;
/** An account that must join first should have at least this many invites left (else it waits) */
const MIN_BATCH_FOR_JOIN = 5;
/** Rounds in a row where accounts were available but nothing moved, before giving up */
const MAX_IDLE_RETRIES = 12;
/** Rounds in a row without any Telegram connection (proxy down) before giving up */
const MAX_NETWORK_RETRIES = 24;
const CONNECT_TIMEOUT_MS = 45_000;
/** Contact import limit hit → rest the account this long */
const CONTACT_LIMIT_REST_SEC = 6 * 3600;
const USABLE_STATUSES = ["ACTIVE", "COOLING", "FLOOD_WAIT"];

/** Problems no other account can work around — the whole order stops. */
class OrderStop extends Error {
  constructor(
    public reason: "link" | "full" | "config" | "rights" | "stopped",
    message: string,
  ) {
    super(message);
  }
}

const CONFIG_ERRORS = new Set(["API_CREDENTIALS", "PROXY_NOT_CONFIGURED", "API_ID_INVALID", "API_ID_PUBLISHED_FLOOD"]);

function faReason(info: TgErrorInfo) {
  return TG_ERROR_FA[info.code] ? `${TG_ERROR_FA[info.code]} (${info.code})` : info.code;
}

function faTime(d: Date) {
  return d.toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" });
}

function label(account: { phone: string | null; username: string | null; id: string }) {
  return account.phone || (account.username ? `@${account.username}` : account.id.slice(0, 8));
}

async function orderStatus(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  return order?.status as OrderStatus | undefined;
}

async function shouldStop(orderId: string, stats?: { stop: OrderStop | null }) {
  if (stats?.stop) return true;
  const status = await orderStatus(orderId);
  return !status || !RUNNABLE_ORDER_STATUSES.includes(status);
}

type ClaimedTarget = { id: string; value: string; kind: "USERNAME" | "PHONE" };

/** Atomically claim the next PENDING target (safe for parallel account workers) */
async function claimNextTarget(orderId: string): Promise<ClaimedTarget | null> {
  const rows = await prisma.$queryRaw<ClaimedTarget[]>`
    UPDATE "OrderTarget" SET "status" = 'CLAIMED'
    WHERE "id" = (
      SELECT "id" FROM "OrderTarget"
      WHERE "orderId" = ${orderId} AND "status" = 'PENDING'
      ORDER BY "attempts" ASC, "createdAt" ASC, "id" ASC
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

/** A try that ended without a result: back to the end of the queue, or FAILED after a few tries. */
async function retryTargetLater(target: ClaimedTarget, orderId: string, accountId: string, code?: string, message?: string) {
  const row = await prisma.orderTarget.update({
    where: { id: target.id },
    data: { attempts: { increment: 1 } },
    select: { attempts: true },
  });
  if (row.attempts >= MAX_TARGET_ATTEMPTS) {
    await recordInvite({
      orderId,
      targetId: target.id,
      accountId,
      status: "FAILED",
      errorCode: code || "MAX_ATTEMPTS",
      errorMessage: `${MAX_TARGET_ATTEMPTS} tries without a result${message ? ` — ${message}` : ""}`,
    });
    return "failed" as const;
  }
  await releaseClaim(target.id);
  return "requeued" as const;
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
  /** the invite request itself reached Telegram (counts toward the invite limits) */
  sent?: boolean;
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
  joinedAt: Date | null;
  leftAt: Date | null;
  joinedByUs: boolean;
  account: MtAccount & {
    id: string;
    phone: string | null;
    username: string | null;
    status: string;
    floodWaitUntil: Date | null;
    coolingUntil: Date | null;
    lastUsedAt: Date | null;
  };
};

/** Still inside the group from an earlier round of this order? */
function isMember(oa: OrderAccountRow) {
  return Boolean(oa.joinedAt && !oa.leftAt);
}

/** Skip for this run only (quota, flood wait…) or permanently for this order (no rights, dead…) */
async function skipAccount(oaId: string, reason: string) {
  const temporary = TEMPORARY_REASONS.has(reason);
  await prisma.orderAccount
    .update({ where: { id: oaId }, data: { skipped: !temporary, skipReason: reason.slice(0, 200) } })
    .catch(() => undefined);
  return temporary;
}

async function markAccountFailed(accountId: string, status: "DEAD_SESSION" | "BANNED", info: TgErrorInfo) {
  await prisma.account.update({
    where: { id: accountId },
    data: { status, statusReason: `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500) },
  });
}

interface RoundStats {
  /** set by the first account that hits an order-wide problem; the others stop at once */
  stop: OrderStop | null;
  processed: number;
  /** accounts that could not reach Telegram (proxy / network) */
  networkFailures: number;
  /** accounts that actually connected this round */
  connected: number;
}

/**
 * One account's turn on an order. It claims a target *before* connecting, so
 * an account never joins the group unless there is work for it, then keeps
 * inviting until targets run out, its limits are reached or Telegram stops it.
 */
async function runAccountWorker(opts: {
  orderId: string;
  groupLink: string;
  oa: OrderAccountRow;
  stats: RoundStats;
  settings: Settings;
}): Promise<number> {
  const { orderId, groupLink, oa, stats, settings } = opts;
  const account = oa.account;
  const name = label(account);
  const wasMember = isMember(oa);

  const pre = await canAccountInvite(account.id, { needsJoin: !wasMember });
  if (!pre.ok) {
    await skipAccount(oa.id, pre.reason);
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

  // Work first, connection second: no target → no connect, no join.
  let held: ClaimedTarget | null = await claimNextTarget(orderId);
  if (!held) {
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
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
      stats.connected++;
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

    // ── join the group (or confirm membership)
    if (!wasMember) await sleep(settings.joinDelayMs);
    try {
      group = await joinWithRetries(client, groupLink, settings.maxJoinRetries);
    } catch (err) {
      const info = tgError(err);
      if (joinMaybeDone(err)) {
        // The join request went out but no answer came: it may be inside — count it and make sure it leaves
        await recordJoin(account.id, orderId);
        await prisma.orderAccount.update({ where: { id: oa.id }, data: { joinedByUs: true } }).catch(() => undefined);
        oa.joinedByUs = true;
        if (settings.leaveAfterOrder) {
          await scheduleGroupLeave(orderId, { groupLink, accountIds: [account.id] }).catch(() => undefined);
        }
      }
      if (isFatalLinkError(info)) throw new OrderStop("link", faReason(info));
      if (info.code === "USERS_TOO_MUCH") throw new OrderStop("full", faReason(info));
      if (info.code === "INVITE_ADMIN_ONLY") throw new OrderStop("rights", faReason(info));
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

    if (group.joinedNow) await recordJoin(account.id, orderId);
    // Once this order made the account join, it stays "ours" (also after a leave that failed)
    const joinedByUs = group.joinedNow || oa.joinedByUs;
    const joinedAt = wasMember && oa.joinedAt ? oa.joinedAt : new Date();
    await prisma.orderAccount.update({
      where: { id: oa.id },
      data: { joinedAt, leftAt: null, joinedByUs, skipReason: null },
    });
    oa.joinedAt = joinedAt;
    oa.leftAt = null;
    oa.joinedByUs = joinedByUs;
    if (group.joinedNow) await logOrder(orderId, `${name} وارد گروه شد`);

    const entity = group.entity;
    await prisma.order.update({ where: { id: orderId }, data: { groupTitle: entity.title, groupId: String(entity.id) } });

    // Members may not add people here (and this account is no admin): stop before more accounts join
    const blocked = inviteBlockReason(entity);
    if (blocked) throw new OrderStop("rights", TG_ERROR_FA[blocked] ?? blocked);

    // ── invite loop
    const floodSleep = Math.min(settings.floodSleepThresholdSec, 60);
    let streak = 0;
    while (held) {
      if (await shouldStop(orderId, stats)) break;
      const target: ClaimedTarget = held;

      let outcome: InviteOutcome;
      let contactUser: Api.User | null = null;
      try {
        const resolved = await resolveTarget(client, target.value, target.kind);
        if (resolved.kind === "user") {
          if (resolved.contactImported) {
            contactUser = resolved.user;
            await recordContactImport(account.id, orderId);
          }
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
      if (outcome.sent) await recordInviteSent(account.id, orderId, outcome.status === "SUCCESS");

      // Account-level outcomes: the account stops, the target goes back to the queue (finally releases `held`)
      switch (outcome.status) {
        case "ACCOUNT_FLOOD": {
          const until = await applyFloodWait(account.id, outcome.seconds ?? 60);
          await skipAccount(oa.id, "FLOOD_WAIT");
          await logOrder(orderId, `${name} فلود شد (${outcome.seconds ?? "?"} ثانیه) — تا ${faTime(until)} استراحت`, "warn");
          return processed;
        }
        case "ACCOUNT_PEER_FLOOD":
          await applyPeerFlood(account.id);
          await skipAccount(oa.id, "COOLING");
          await logOrder(orderId, `${name} محدودیت اسپم گرفت (${outcome.errorCode}) — موقتاً کنار گذاشته شد`, "warn");
          return processed;
        case "CONTACT_LIMIT":
          await applyRest(account.id, CONTACT_LIMIT_REST_SEC, "CONTACT_LIMIT: سقف افزودن مخاطب (شماره) پر شد");
          await skipAccount(oa.id, "CONTACT_LIMIT");
          await logOrder(orderId, `${name} به سقف افزودن شماره رسید — چند ساعت استراحت`, "warn");
          return processed;
        case "ACCOUNT_NO_RIGHTS": {
          await skipAccount(oa.id, `NO_INVITE_RIGHTS: ${outcome.errorCode}`);
          await logOrder(
            orderId,
            `${name} اجازه دعوت در این گروه را ندارد — ${TG_ERROR_FA[outcome.errorCode ?? ""] ?? outcome.errorCode}`,
            "warn",
          );
          if (outcome.errorCode === "CHAT_ADMIN_REQUIRED") {
            // Several accounts told the same thing → it is the group, not the account
            const hits = await prisma.orderAccount.count({
              where: { orderId, skipReason: "NO_INVITE_RIGHTS: CHAT_ADMIN_REQUIRED" },
            });
            if (hits >= ADMIN_ONLY_ACCOUNTS_TO_STOP) throw new OrderStop("rights", TG_ERROR_FA.INVITE_ADMIN_ONLY);
          }
          return processed;
        }
        case "GROUP_FULL":
          throw new OrderStop("full", TG_ERROR_FA.USERS_TOO_MUCH);
        case "ACCOUNT_DEAD":
          throw codeError(outcome.errorCode || "SESSION_DEAD", outcome.errorMessage || "dead");
        case "TRANSIENT": {
          // Connection trouble: this account stops; the target goes back for another try
          await retryTargetLater(target, orderId, account.id, outcome.errorCode, outcome.errorMessage);
          held = null;
          await logOrder(orderId, `قطعی ارتباط ${name}: ${outcome.errorMessage}`.slice(0, 400), "warn");
          return processed;
        }
        case "FAILED": {
          // No result for this target: try it again later (maybe with another account)
          const fate = await retryTargetLater(target, orderId, account.id, outcome.errorCode, outcome.errorMessage);
          held = null;
          if (fate === "failed") processed++;
          streak++;
          if (streak >= MAX_ACCOUNT_STREAK) {
            await logOrder(
              orderId,
              `${name}: ${streak} خطای پیاپی (${outcome.errorCode}) — نوبت این اکانت تمام شد`.slice(0, 400),
              "warn",
            );
            return processed;
          }
          break;
        }
        default: {
          streak = 0;
          await recordInvite({
            orderId,
            targetId: target.id,
            accountId: account.id,
            status: outcome.status as InviteStatus,
            errorCode: outcome.errorCode,
            errorMessage: outcome.errorMessage,
          });
          held = null;
          await prisma.orderAccount.update({ where: { id: oa.id }, data: { inviteCount: { increment: 1 } } });
          if (!outcome.sent) {
            await prisma.account.update({ where: { id: account.id }, data: { lastUsedAt: new Date() } });
          }
          processed++;
        }
      }

      // ── next target, if this account may keep going
      const quota = await canAccountInvite(account.id);
      if (!quota.ok) {
        await skipAccount(oa.id, quota.reason);
        if (quota.quota) {
          await logOrder(
            orderId,
            `${name} به ${QUOTA_FA[quota.quota]} رسید${quota.until ? ` — دوباره از ${faTime(quota.until)}` : ""}`,
          );
        }
        break;
      }
      if (await shouldStop(orderId, stats)) break;
      // Claim first: when nothing is left the account is done at once, no idle pause
      held = await claimNextTarget(orderId);
      if (!held) break;
      await sleep(randomBetween(settings.inviteDelayMinMs, settings.inviteDelayMaxMs));
    }

    return processed;
  } catch (err) {
    if (err instanceof OrderStop) {
      // Tell the accounts working in parallel to stop right away
      stats.stop ??= err;
      throw err;
    }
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
    if (held) await releaseClaim(held.id).catch(() => undefined);

    // Leave as soon as this account's turn is over — done, limited, flooded or failed.
    // Groups the account was already in before the order are never left.
    if (client && group && oa.joinedByUs && settings.leaveAfterOrder) {
      let left = false;
      if (settings.leaveDelayMs > 0) await sleep(Math.min(settings.leaveDelayMs, 10_000));
      try {
        await leaveGroup(client, group.entity);
        left = true;
      } catch (err) {
        // A dead session cannot leave anything; otherwise retry from the background job
        if (!accountFailureStatus(tgError(err))) {
          await scheduleGroupLeave(orderId, { groupLink, accountIds: [account.id] }).catch(() => undefined);
        }
      }
      if (left) {
        await prisma.orderAccount.update({ where: { id: oa.id }, data: { leftAt: new Date() } }).catch(() => undefined);
        oa.leftAt = new Date();
        await logOrder(orderId, `${name} از گروه خارج شد`).catch(() => undefined);
      }
    }
    await closeMtClient(client);
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    if (processed > 0) await logOrder(orderId, `${name} کارش در این دور تمام شد (${processed} مورد)`);
    stats.processed += processed;
    if (client) await sleep(settings.accountSwitchDelayMs);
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
  rights: "اکانت‌ها اجازه افزودن عضو به این گروه را ندارند",
  stopped: "سفارش متوقف شد",
};

const ORDER_ACCOUNT_INCLUDE = {
  account: {
    select: {
      id: true,
      phone: true,
      username: true,
      status: true,
      floodWaitUntil: true,
      coolingUntil: true,
      lastUsedAt: true,
      ...MT_ACCOUNT_SELECT,
    },
  },
} as const;

async function loadOrderAccounts(orderId: string) {
  return (await prisma.orderAccount.findMany({
    where: { orderId, skipped: false },
    include: ORDER_ACCOUNT_INCLUDE,
    orderBy: { assignedAt: "asc" },
  })) as OrderAccountRow[];
}

/**
 * Attached accounts that could start right now, best first: accounts still
 * inside the group (their leave failed) need no join; then the ones with the
 * most quota left, so each join is worth a real batch of invites. An account
 * that would join for only a couple of invites is used only when nothing
 * better is there.
 */
async function readyAccounts(rows: OrderAccountRow[], settings: Settings, pending: number) {
  const now = new Date();
  const healthy = rows.filter(
    (oa) =>
      USABLE_STATUSES.includes(oa.account.status) &&
      !(oa.account.floodWaitUntil && oa.account.floodWaitUntil > now) &&
      !(oa.account.coolingUntil && oa.account.coolingUntil > now),
  );
  const usage = await getUsage(prisma, healthy.map((oa) => oa.account.id), now);
  const scored = healthy
    .filter((oa) => !quotaBlock(usage.get(oa.account.id)!, settings, { needsJoin: !isMember(oa) }))
    .map((oa) => ({ oa, member: isMember(oa), left: remainingInvites(usage.get(oa.account.id)!, settings) }))
    .sort(
      (a, b) =>
        Number(b.member) - Number(a.member) ||
        b.left - a.left ||
        (a.oa.account.lastUsedAt?.getTime() ?? 0) - (b.oa.account.lastUsedAt?.getTime() ?? 0),
    );
  const minBatch = Math.min(MIN_BATCH_FOR_JOIN, pending);
  const worth = scored.filter((x) => x.member || x.left >= minBatch);
  return (worth.length ? worth : scored).map((x) => x.oa);
}

async function finishOrder(orderId: string, data: { status: "COMPLETED" | "FAILED"; errorMessage: string | null }, log: string) {
  await prisma.order.update({
    where: { id: orderId },
    data: { ...data, finishedAt: new Date(), ...(data.status === "COMPLETED" ? { retryCount: 0 } : {}) },
  });
  await prisma.orderTarget.updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING" } });
  await logOrder(orderId, log, data.status === "COMPLETED" ? "info" : "error");
  await scheduleGroupLeave(orderId).catch(() => undefined);
}

async function waitAndRetry(orderId: string, retryCount: number, delayMs: number, message: string, log: string) {
  await prisma.order.update({
    where: { id: orderId },
    data: { status: "QUEUED", retryCount, errorMessage: message },
  });
  await logOrder(orderId, log, "warn");
  await requeueOrder(orderId, delayMs);
}

async function runOrder(orderId: string) {
  const settings = await getSettings();
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || !RUNNABLE_ORDER_STATUSES.includes(order.status as OrderStatus)) return;

  // We hold the order lock, so any CLAIMED target is a leftover from a crash
  await prisma.orderTarget.updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING" } });

  const pendingCount = await prisma.orderTarget.count({ where: { orderId, status: "PENDING" } });
  if (!pendingCount) {
    await finishOrder(orderId, { status: "COMPLETED", errorMessage: null }, "هدفی باقی نمانده — سفارش تمام شد");
    return;
  }

  // ── how many accounts should work at once: as few as the workload needs
  const budget = Math.min(order.maxAccounts || settings.maxAccountsPerOrder, settings.maxAccountsPerOrder);
  const capacity = perAccountCapacity(settings);
  const parallelCap = Math.max(1, Math.min(settings.parallelAccountsPerOrder, settings.maxConcurrentAccountsGlobal));
  const wanted = Math.max(1, Math.min(parallelCap, Math.ceil(pendingCount / capacity)));

  let rows = await loadOrderAccounts(orderId);
  let ready = await readyAccounts(rows, settings, pendingCount);
  if (ready.length < wanted) {
    const added = await attachMoreAccounts(orderId, wanted - ready.length, budget);
    if (added > 0) {
      rows = await loadOrderAccounts(orderId);
      ready = await readyAccounts(rows, settings, pendingCount);
      await logOrder(orderId, `${added} اکانت آزاد به سفارش اضافه شد`);
    }
  }

  if (!ready.length) {
    // Nothing can start right now — wait for flood waits / rolling limits to free up
    if (!(await hasUsableAccounts())) {
      await finishOrder(
        orderId,
        { status: "FAILED", errorMessage: "هیچ اکانت سالمی در استخر نیست" },
        "هیچ اکانت سالمی در استخر نیست — سفارش متوقف شد",
      );
      return;
    }
    const attachedTotal = await prisma.orderAccount.count({ where: { orderId } });
    const usableAttached = rows.filter((oa) => USABLE_STATUSES.includes(oa.account.status)).length;
    if (!usableAttached && attachedTotal >= budget) {
      await finishOrder(
        orderId,
        { status: "FAILED", errorMessage: `هر ${budget} اکانت مجاز این سفارش کنار گذاشته شدند` },
        "سقف اکانت این سفارش پر شده و هیچ‌کدام قابل استفاده نیستند — تعداد اکانت سفارش را بیشتر کنید و تلاش مجدد بزنید",
      );
      return;
    }
    const next = await nextAccountAvailableAt();
    const delayMs = next ? Math.min(Math.max(next.getTime() - Date.now(), 60_000), 30 * 60_000) : 15 * 60_000;
    const at = faTime(new Date(Date.now() + delayMs));
    await waitAndRetry(
      orderId,
      order.retryCount,
      delayMs,
      `${pendingCount} هدف منتظر آزاد شدن سهمیه اکانت‌ها`,
      `همه اکانت‌ها در استراحت یا به سقف رسیده‌اند — بررسی دوباره حدود ${at}`,
    );
    return;
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: "RUNNING", startedAt: order.startedAt ?? new Date(), errorMessage: null },
  });
  await logOrder(orderId, `اجرا: ${pendingCount} هدف در انتظار — ${Math.min(wanted, ready.length)} اکانت هم‌زمان`);

  const stats: RoundStats = { stop: null, processed: 0, networkFailures: 0, connected: 0 };
  try {
    await mapPool(ready, Math.min(wanted, ready.length), async (oa) => {
      if (await shouldStop(orderId, stats)) return;
      // Targets all taken — don't even lock the remaining accounts
      if (!(await prisma.orderTarget.count({ where: { orderId, status: "PENDING" } }))) return;
      await runAccountWorker({ orderId, groupLink: order.groupLink, oa, stats, settings });
    });
  } catch (err) {
    if (err instanceof OrderStop) {
      const text = `${STOP_MESSAGES[err.reason]} — ${err.message}`.slice(0, 1000);
      await finishOrder(orderId, { status: "FAILED", errorMessage: text }, text);
      return;
    }
    throw err;
  }

  const latest = await prisma.order.findUnique({ where: { id: orderId } });
  if (!latest) return;
  if (!RUNNABLE_ORDER_STATUSES.includes(latest.status as OrderStatus)) {
    // Paused / cancelled meanwhile — a cancel cleans up the group memberships
    if (latest.status === "CANCELLED") await scheduleGroupLeave(orderId).catch(() => undefined);
    await publishProgress(orderId);
    return;
  }

  const remaining = await prisma.orderTarget.count({ where: { orderId, status: "PENDING" } });
  if (remaining === 0) {
    await finishOrder(orderId, { status: "COMPLETED", errorMessage: null }, "سفارش با موفقیت تمام شد ✅");
    return;
  }

  if (stats.processed > 0) {
    // Progress — go straight on with the accounts that are still fresh
    await prisma.order.update({ where: { id: orderId }, data: { status: "QUEUED", retryCount: 0, errorMessage: null } });
    await requeueOrder(orderId, 3_000);
    return;
  }

  if (stats.connected === 0 && stats.networkFailures === 0) {
    // No account even got to connect: busy in another order or all global slots taken — just wait
    await waitAndRetry(
      orderId,
      latest.retryCount || 0,
      45_000,
      `${remaining} هدف در انتظار اکانت آزاد`,
      "اکانت‌ها مشغول سفارش دیگری هستند یا ظرفیت اتصال هم‌زمان پر است — کمی بعد دوباره",
    );
    return;
  }

  const networkDown = stats.networkFailures > 0 && stats.connected === 0;
  const idle = (latest.retryCount || 0) + 1;
  if (networkDown) {
    if (idle > MAX_NETWORK_RETRIES) {
      await finishOrder(
        orderId,
        { status: "FAILED", errorMessage: `${remaining} هدف باقی ماند — اتصال به تلگرام برقرار نشد (پروکسی را بررسی کنید)` },
        `بعد از ${MAX_NETWORK_RETRIES} تلاش اتصال برقرار نشد`,
      );
      return;
    }
    // 1, 2, 4 … up to 15 minutes
    const delayMs = Math.min(60_000 * 2 ** Math.min(idle - 1, 4), 15 * 60_000);
    await waitAndRetry(
      orderId,
      idle,
      delayMs,
      "اتصال به تلگرام برقرار نشد (پروکسی؟)",
      `اتصال به تلگرام برقرار نشد — تلاش دوباره حدود ${Math.round(delayMs / 60_000)} دقیقه دیگر`,
    );
    return;
  }

  if (idle > MAX_IDLE_RETRIES) {
    await finishOrder(
      orderId,
      { status: "FAILED", errorMessage: `${remaining} هدف باقی ماند — اکانت‌ها نتوانستند پیشرفت کنند (رویدادها را ببینید)` },
      `بعد از ${MAX_IDLE_RETRIES} دور بدون پیشرفت متوقف شد`,
    );
    return;
  }
  await waitAndRetry(
    orderId,
    idle,
    60_000,
    `${remaining} هدف در انتظار`,
    `${remaining} هدف باقی‌مانده — دور بعد حدود ۱ دقیقه دیگر`,
  );
}
