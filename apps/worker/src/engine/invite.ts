import bigInt from "big-integer";
import { prisma } from "@gmp/db";
import {
  accountFailureStatus,
  isFatalLinkError,
  isTransientError,
  RUNNABLE_ORDER_STATUSES,
  tgError,
  type OrderStatus,
  type TgErrorInfo,
} from "@gmp/shared";
import { Api, createMtClient, TelegramClient } from "../lib/teleproto";
import { getSettings } from "../lib/settings";
import { logOrder, publishProgress } from "../lib/progress";
import { parseGroupLink, randomBetween, sleep, withTimeout } from "../lib/utils";
import {
  applyFloodWait,
  applyPeerFlood,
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
const REQUEST_TIMEOUT_MS = 60_000;

class OrderStop extends Error {
  constructor(public reason: "link" | "stopped", message: string) {
    super(message);
  }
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

function isAlreadyParticipant(info: TgErrorInfo) {
  return info.code === "USER_ALREADY_PARTICIPANT";
}

/** Join the target group and return its entity (channel/supergroup or basic chat) */
async function joinGroup(client: TelegramClient, link: string): Promise<unknown> {
  const parsed = parseGroupLink(link);
  if (parsed.hash) {
    try {
      const updates = (await client.invoke(new Api.messages.ImportChatInvite({ hash: parsed.hash }))) as {
        chats?: unknown[];
      };
      if (updates.chats?.[0]) return updates.chats[0];
    } catch (err) {
      const info = tgError(err);
      if (!isAlreadyParticipant(info)) throw err;
    }
    const check = await client.invoke(new Api.messages.CheckChatInvite({ hash: parsed.hash }));
    if ("chat" in check && check.chat) return check.chat;
    throw Object.assign(new Error("Joined but could not resolve the group"), { errorMessage: "LINK_INVALID" });
  }
  if (parsed.username) {
    const entity = await client.getEntity(parsed.username);
    const className = (entity as { className?: string }).className;
    if (className === "User") {
      throw Object.assign(new Error("The link points to a user, not a group"), { errorMessage: "LINK_INVALID" });
    }
    try {
      await client.invoke(new Api.channels.JoinChannel({ channel: entity as never }));
    } catch (err) {
      const info = tgError(err);
      if (!isAlreadyParticipant(info)) throw err;
    }
    return entity;
  }
  throw Object.assign(new Error("Invalid group link"), { errorMessage: "LINK_INVALID" });
}

async function leaveGroup(client: TelegramClient, entity: unknown) {
  const className = (entity as { className?: string })?.className;
  try {
    if (className === "Chat") {
      const id = (entity as { id?: unknown }).id;
      await client.invoke(new Api.messages.DeleteChatUser({ chatId: id as never, userId: "me" as never }));
    } else {
      await client.invoke(new Api.channels.LeaveChannel({ channel: entity as never }));
    }
  } catch {
    /* best effort */
  }
}

/** Returns the user, null when the target does not exist, or throws (flood, network…) */
async function resolveTarget(
  client: TelegramClient,
  value: string,
  kind: "USERNAME" | "PHONE",
): Promise<{ user: unknown | null; contactImported: boolean }> {
  if (kind === "PHONE") {
    const clean = value.replace(/[^\d+]/g, "");
    const result = (await client.invoke(
      new Api.contacts.ImportContacts({
        contacts: [
          new Api.InputPhoneContact({
            clientId: bigInt(Date.now()).multiply(1000).add(Math.floor(Math.random() * 1000)),
            phone: clean,
            firstName: "U",
            lastName: clean.slice(-4),
          }),
        ],
      }),
    )) as { users?: unknown[] };
    const user = result.users?.[0] ?? null;
    return { user, contactImported: Boolean(user) };
  }

  try {
    const user = await client.getEntity(value.replace(/^@/, ""));
    const className = (user as { className?: string }).className;
    if (className !== "User") return { user: null, contactImported: false };
    return { user, contactImported: false };
  } catch (err) {
    const info = tgError(err);
    if (
      ["USERNAME_NOT_OCCUPIED", "USERNAME_INVALID", "PEER_ID_INVALID"].includes(info.code) ||
      /cannot find any entity|no user has/i.test(info.message)
    ) {
      return { user: null, contactImported: false };
    }
    throw err;
  }
}

async function forgetContact(client: TelegramClient, user: unknown) {
  try {
    await client.invoke(new Api.contacts.DeleteContacts({ id: [user as never] }));
  } catch {
    /* keeping the contact is harmless */
  }
}

type InviteOutcome = {
  status: InviteStatus | "ACCOUNT_FLOOD" | "ACCOUNT_PEER_FLOOD" | "ACCOUNT_NO_RIGHTS" | "ACCOUNT_DEAD" | "TRANSIENT";
  errorCode?: string;
  errorMessage?: string;
  seconds?: number;
};

function classifyInviteError(err: unknown): InviteOutcome {
  const info = tgError(err);
  const dead = accountFailureStatus(info);
  if (dead) return { status: "ACCOUNT_DEAD", errorCode: info.code, errorMessage: info.message };
  if (info.code === "FLOOD_WAIT" || info.code === "SLOWMODE_WAIT") {
    return { status: "ACCOUNT_FLOOD", errorCode: "FLOOD_WAIT", seconds: info.seconds ?? 60, errorMessage: info.message };
  }
  if (info.code === "PEER_FLOOD") return { status: "ACCOUNT_PEER_FLOOD", errorCode: info.code, errorMessage: info.message };
  if (["USER_PRIVACY_RESTRICTED", "USER_NOT_MUTUAL_CONTACT", "USER_KICKED"].includes(info.code)) {
    return { status: "PRIVACY", errorCode: info.code, errorMessage: info.message };
  }
  if (["USER_ALREADY_PARTICIPANT"].includes(info.code)) {
    return { status: "ALREADY_MEMBER", errorCode: info.code };
  }
  if (
    [
      "USER_ID_INVALID",
      "USER_BOT",
      "BOT_GROUPS_BLOCKED",
      "USER_CHANNELS_TOO_MUCH",
      "USER_BLOCKED",
      "INPUT_USER_DEACTIVATED",
      "USER_DELETED",
      "USERNAME_NOT_OCCUPIED",
      "USERNAME_INVALID",
      "PEER_ID_INVALID",
      "USERS_TOO_MUCH",
    ].includes(info.code)
  ) {
    return { status: "INVALID", errorCode: info.code, errorMessage: info.message };
  }
  if (
    [
      "CHAT_ADMIN_REQUIRED",
      "INVITE_FORBIDDEN",
      "USER_BANNED_IN_CHANNEL",
      "CHAT_WRITE_FORBIDDEN",
      "CHANNEL_PRIVATE",
      "USER_NOT_PARTICIPANT",
      "CHAT_MEMBER_ADD_FAILED",
    ].includes(info.code)
  ) {
    return { status: "ACCOUNT_NO_RIGHTS", errorCode: info.code, errorMessage: info.message };
  }
  if (isTransientError(info)) return { status: "TRANSIENT", errorCode: info.code, errorMessage: info.message };
  return { status: "FAILED", errorCode: info.code, errorMessage: info.message };
}

async function inviteUser(client: TelegramClient, entity: unknown, user: unknown): Promise<InviteOutcome> {
  try {
    const isBasicChat = (entity as { className?: string })?.className === "Chat";
    const result = (await withTimeout(
      client.invoke(
        isBasicChat
          ? new Api.messages.AddChatUser({
              chatId: (entity as { id: unknown }).id as never,
              userId: user as never,
              fwdLimit: 0,
            })
          : new Api.channels.InviteToChannel({ channel: entity as never, users: [user as never] }),
      ),
      REQUEST_TIMEOUT_MS,
      "Invite",
    )) as { missingInvitees?: Array<{ premiumWouldAllowInvite?: boolean; premiumRequiredForPm?: boolean }> };

    // Since layer 166 privacy-restricted users are reported here, not thrown.
    const missing = result?.missingInvitees?.[0];
    if (missing) {
      return {
        status: "PRIVACY",
        errorCode: missing.premiumWouldAllowInvite ? "PREMIUM_REQUIRED" : "USER_PRIVACY_RESTRICTED",
        errorMessage: "User privacy settings do not allow being added",
      };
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

type OrderAccountRow = {
  id: string;
  account: {
    id: string;
    phone: string | null;
    username: string | null;
    sessionString: string;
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

async function joinWithRetries(client: TelegramClient, link: string, retries: number) {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await withTimeout(joinGroup(client, link), REQUEST_TIMEOUT_MS, "Join");
    } catch (err) {
      lastErr = err;
      const info = tgError(err);
      // Only connection hiccups are worth retrying right away
      if (!isTransientError(info) || attempt === retries) throw err;
      await sleep(3000 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** Returns how many targets this account processed */
async function runAccountWorker(opts: { orderId: string; groupLink: string; oa: OrderAccountRow }): Promise<number> {
  const { orderId, groupLink, oa } = opts;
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
  let entity: unknown = null;
  let processed = 0;
  try {
    client = await createMtClient(account.sessionString);
    await withTimeout(client.connect(), CONNECT_TIMEOUT_MS, "Telegram connection");
    if (!(await withTimeout(client.isUserAuthorized(), CONNECT_TIMEOUT_MS, "Authorization check"))) {
      await prisma.account.update({
        where: { id: account.id },
        data: { status: "DEAD_SESSION", statusReason: "Session is no longer authorized" },
      });
      await skipAccount(oa.id, "DEAD_SESSION");
      await logOrder(orderId, `سشن ${name} منقضی شده — کنار گذاشته شد`, "warn");
      return 0;
    }

    await sleep(settings.joinDelayMs);
    try {
      entity = await joinWithRetries(client, groupLink, settings.maxJoinRetries);
    } catch (err) {
      const info = tgError(err);
      if (isFatalLinkError(info)) {
        throw new OrderStop("link", `${info.code}: ${info.message}`);
      }
      const dead = accountFailureStatus(info);
      if (dead) {
        await prisma.account.update({
          where: { id: account.id },
          data: { status: dead, statusReason: `${info.code}: ${info.message}`.slice(0, 500) },
        });
      } else if (info.code === "FLOOD_WAIT") {
        await applyFloodWait(account.id, info.seconds ?? 60);
      }
      await skipAccount(
        oa.id,
        info.code === "FLOOD_WAIT" ? "FLOOD_WAIT" : isTransientError(info) ? "NETWORK" : `JOIN_FAILED: ${info.code}`,
      );
      await logOrder(orderId, `عضویت ${name} در گروه ناموفق بود: ${info.code}`, "warn");
      return 0;
    }

    await prisma.orderAccount.update({ where: { id: oa.id }, data: { joinedAt: new Date(), skipReason: null } });

    const e = entity as { title?: string; id?: unknown };
    if (e?.title || e?.id != null) {
      await prisma.order.update({
        where: { id: orderId },
        data: {
          ...(e.title ? { groupTitle: e.title } : {}),
          ...(e.id != null ? { groupId: String(e.id) } : {}),
        },
      });
    }

    let unknownStreak = 0;
    while (!(await shouldStop(orderId))) {
      const quota = await canAccountInvite(account.id);
      if (!quota.ok) {
        await skipAccount(oa.id, quota.reason || "unavailable");
        if (quota.reason === "HOUR_LIMIT" || quota.reason === "DAY_LIMIT") {
          await logOrder(orderId, `سقف دعوت ${name} پر شد (${quota.reason})`);
        }
        break;
      }

      const target = await claimNextTarget(orderId);
      if (!target) break;

      let outcome: InviteOutcome;
      let contactUser: unknown = null;
      try {
        const resolved = await withTimeout(resolveTarget(client, target.value, target.kind), REQUEST_TIMEOUT_MS, "Resolve");
        if (resolved.contactImported) contactUser = resolved.user;
        outcome = resolved.user
          ? await inviteUser(client, entity, resolved.user)
          : {
              status: "INVALID",
              errorCode: target.kind === "PHONE" ? "PHONE_NOT_ON_TELEGRAM" : "USERNAME_NOT_FOUND",
              errorMessage: "Could not resolve user",
            };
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
          await logOrder(orderId, `${name} محدودیت اسپم (PEER_FLOOD) گرفت — موقتاً کنار گذاشته شد`, "warn");
          return processed;
        case "ACCOUNT_NO_RIGHTS":
          await releaseClaim(target.id);
          await skipAccount(oa.id, `NO_INVITE_RIGHTS: ${outcome.errorCode}`);
          await logOrder(orderId, `${name} اجازه دعوت در این گروه را ندارد (${outcome.errorCode})`, "warn");
          return processed;
        case "ACCOUNT_DEAD":
          await releaseClaim(target.id);
          throw Object.assign(new Error(outcome.errorMessage || "dead"), { errorMessage: outcome.errorCode });
        case "TRANSIENT":
          await releaseClaim(target.id);
          await logOrder(orderId, `قطعی ارتباط ${name}: ${outcome.errorMessage}`, "warn");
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

      await recordInvite({
        orderId,
        targetId: target.id,
        accountId: account.id,
        status: outcome.status,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
      });
      await bumpInviteCounters(account.id, outcome.status === "SUCCESS" || outcome.status === "ALREADY_MEMBER");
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
      await prisma.account.update({
        where: { id: account.id },
        data: { status: dead, statusReason: `${info.code}: ${info.message}`.slice(0, 500) },
      });
      await skipAccount(oa.id, dead);
      await logOrder(orderId, `${name} از دسترس خارج شد (${info.code})`, "error");
    } else {
      await logOrder(orderId, `خطای اکانت ${name}: ${info.code} ${info.message}`.slice(0, 500), "error");
    }
    return processed;
  } finally {
    clearInterval(renewTimer);
    if (client) {
      if (entity) {
        await sleep(settings.leaveDelayMs);
        await withTimeout(leaveGroup(client, entity), 20_000, "Leave").catch(() => undefined);
        await prisma.orderAccount.update({ where: { id: oa.id }, data: { leftAt: new Date() } }).catch(() => undefined);
      }
      try {
        await withTimeout(client.disconnect(), 10_000, "Disconnect");
      } catch {
        /* ignore */
      }
    }
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    if (processed > 0) await logOrder(orderId, `${name} کارش تمام شد (${processed} مورد)`);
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

async function runOrder(orderId: string) {
  const settings = await getSettings();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      accounts: {
        where: { skipped: false },
        include: { account: { select: { id: true, phone: true, username: true, sessionString: true, status: true } } },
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

  let processed = 0;
  try {
    await mapPool(accountSlots, parallel, async (oa) => {
      if (await shouldStop(orderId)) return;
      const n = await runAccountWorker({ orderId, groupLink: order.groupLink, oa });
      processed += n;
    });
  } catch (err) {
    if (err instanceof OrderStop && err.reason === "link") {
      await prisma.order.update({
        where: { id: orderId },
        data: { status: "FAILED", finishedAt: new Date(), errorMessage: `لینک گروه قابل استفاده نیست — ${err.message}`.slice(0, 1000) },
      });
      await prisma.orderTarget.updateMany({ where: { orderId, status: "CLAIMED" }, data: { status: "PENDING" } });
      await logOrder(orderId, `لینک گروه نامعتبر یا منقضی است (${err.message})`, "error");
      return;
    }
    throw err;
  }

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

  // Only rounds without any progress count toward giving up
  const idleRetries = processed > 0 ? 0 : (latest.retryCount || 0) + 1;
  if (idleRetries > MAX_IDLE_RETRIES) {
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        errorMessage: `${remaining} هدف باقی ماند — اکانت آزادی پیدا نشد`,
      },
    });
    await logOrder(orderId, `بعد از ${MAX_IDLE_RETRIES} تلاش بدون پیشرفت متوقف شد`, "error");
    return;
  }

  const usable = order.maxAccounts || settings.maxAccountsPerOrder;
  const added = await attachMoreAccounts(orderId, Math.max(1, Math.min(10, usable)));
  let delayMs: number;
  if (added > 0 || processed > 0) {
    delayMs = 5_000;
  } else {
    const next = await nextAccountAvailableAt();
    delayMs = next ? Math.min(Math.max(next.getTime() - Date.now() + 5_000, 60_000), 30 * 60_000) : 5 * 60_000;
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: "QUEUED", retryCount: idleRetries, errorMessage: `${remaining} هدف در انتظار اکانت آزاد` },
  });
  await logOrder(
    orderId,
    added > 0
      ? `${added} اکانت جدید اضافه شد — ادامه کار`
      : `${remaining} هدف باقی‌مانده — ادامه حدود ${Math.round(delayMs / 60_000) || 1} دقیقه دیگر`,
    "warn",
  );
  await requeueOrder(orderId, delayMs);
}
