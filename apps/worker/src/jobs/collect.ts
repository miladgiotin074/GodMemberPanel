/**
 * Target collection: one account joins the group, reads the chat history from
 * the newest message backwards and keeps users who
 *   - are not admins, bots, deleted / scam / fake accounts or our own accounts,
 *   - have a username,
 *   - were seen within the chosen number of days.
 * New users are stored once for the whole database (storeCollected). The
 * account leaves the group when the collection ends, fails or is stopped.
 */
import bigInt from "big-integer";
import { getPoolSnapshot, joinedByUsBefore, markLeftEverywhere, prisma, storeCollected, USABLE_ACCOUNT_STATUSES, type CollectCandidate } from "@gmp/db";
import {
  accountFailureStatus,
  ACCOUNT_JOB_NAMES,
  isFatalLinkError,
  isTransientError,
  LOCK_TTL,
  TG_ERROR_FA,
  tgError,
  type LeaveGroupJobPayload,
} from "@gmp/shared";
import { Api, closeMtClient, connectAccount, createMtClient, mtCall, type TelegramClient } from "@gmp/shared/mtproto";
import { getSettings } from "../lib/settings";
import { redis } from "../lib/redis";
import { linkSignals, randomBetween, sleep, abortReason } from "../lib/utils";
import {
  acquireAccountLock,
  acquireOrderLock,
  releaseOrderLock,
  renewOrderLock,
  lockedAccounts,
  releaseAccountLock,
  releaseGlobalSlot,
  renewAccountLock,
  renewGlobalSlot,
  tryAcquireGlobalSlot,
} from "../lib/locks";
import { recordJoin, applyFloodWait } from "../lib/rate-limit";
import { leaveQueue, notify, collectQueue } from "../lib/queue";
import { joinWithRetries, leaveGroup, RPC_TIMEOUT_MS, type GroupEntity } from "../engine/group";
import { accessHashOf, groupRefOf } from "../engine/telegram";
import { control } from "../engine/control";
import { markAccountFailed } from "../engine/context";

const DAY = 86_400_000;
const PAGE = 100;
/** Short flood waits are slept through; longer ones end the collection with what it has */
const MAX_FLOOD_SLEEP_SEC = 60;
/** Waiting for a free account: retry every 5 min, give up after an hour */
const NO_ACCOUNT_RETRIES = 12;
/** Connection problems: continue later from the last page, a few times */
const NETWORK_RETRIES = 5;

type Settings = Awaited<ReturnType<typeof getSettings>>;

class CollectStop extends Error {}

/** Last seen within `days`? Returns the bucket to store, or null (too long ago / unknown). */
export function activityOf(status: Api.TypeUserStatus | undefined, days: number, now = Date.now()) {
  if (status instanceof Api.UserStatusOnline) return { lastSeen: "ONLINE", lastSeenAt: new Date(now) };
  if (status instanceof Api.UserStatusOffline) {
    const at = status.wasOnline * 1000;
    return now - at <= days * DAY ? { lastSeen: "OFFLINE", lastSeenAt: new Date(at) } : null;
  }
  // Hidden exact time: "recently" is within ~3 days, "last week" within 7, "last month" within 30
  if (status instanceof Api.UserStatusRecently) return { lastSeen: "RECENTLY", lastSeenAt: null };
  if (status instanceof Api.UserStatusLastWeek) return days >= 7 ? { lastSeen: "LAST_WEEK", lastSeenAt: null } : null;
  if (status instanceof Api.UserStatusLastMonth) return days >= 30 ? { lastSeen: "LAST_MONTH", lastSeenAt: null } : null;
  return null;
}

function usernameOf(u: Api.User) {
  if (u.username) return u.username;
  return u.usernames?.find((x) => x.active)?.username ?? null;
}

/** Admins and the creator of the group (members can usually list them). */
async function adminIds(client: TelegramClient, entity: GroupEntity) {
  const ids = new Set<string>();
  try {
    if (entity instanceof Api.Channel) {
      const res = await mtCall(
        client,
        new Api.channels.GetParticipants({ channel: entity, filter: new Api.ChannelParticipantsAdmins(), offset: 0, limit: 200, hash: bigInt(0) }),
        { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 },
      );
      if (res instanceof Api.channels.ChannelParticipants) {
        for (const p of res.participants) {
          const id = (p as { userId?: bigInt.BigInteger }).userId;
          if (id) ids.add(id.toString());
        }
      }
    } else {
      const res = await mtCall(client, new Api.messages.GetFullChat({ chatId: entity.id }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
      const full = res.fullChat;
      if (full instanceof Api.ChatFull && full.participants instanceof Api.ChatParticipants) {
        for (const p of full.participants.participants) {
          if (p instanceof Api.ChatParticipantAdmin || p instanceof Api.ChatParticipantCreator) ids.add(p.userId.toString());
        }
      }
    }
  } catch (err) {
    console.warn("[collect] admin list unavailable", tgError(err).code);
  }
  return ids;
}

/** New members do not see older messages in some groups. */
async function hiddenHistory(client: TelegramClient, entity: GroupEntity) {
  if (!(entity instanceof Api.Channel)) return false;
  try {
    const res = await mtCall(client, new Api.channels.GetFullChannel({ channel: entity }), { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 });
    return res.fullChat instanceof Api.ChannelFull && Boolean(res.fullChat.hiddenPrehistory);
  } catch {
    return false;
  }
}

/** A free account for joining: usable, not resting, under its join cap, not busy. Locked on return. */
async function pickAccount(s: Settings, preferred: string | null) {
  const now = Date.now();
  const rows = await getPoolSnapshot(prisma, redis, LOCK_TTL.poolSnapshotSec);
  const ok = rows.filter(
    (r) =>
      USABLE_ACCOUNT_STATUSES.includes(r.status) &&
      !(r.floodWaitUntil && r.floodWaitUntil.getTime() > now) &&
      !(r.coolingUntil && r.coolingUntil.getTime() > now) &&
      r.joins24h < s.maxJoinsPerAccount24h,
  );
  const ordered = [
    ...ok.filter((r) => r.id === preferred),
    ...ok.filter((r) => r.id !== preferred).sort((a, b) => (a.lastUsedAt?.getTime() ?? 0) - (b.lastUsedAt?.getTime() ?? 0)),
  ].slice(0, 40);
  const busy = await lockedAccounts(redis, ordered.map((r) => r.id));
  for (const r of ordered) {
    if (busy.has(r.id)) continue;
    const token = await acquireAccountLock(redis, r.id);
    if (token) return { accountId: r.id, token };
  }
  return null;
}

async function retryCounter(key: string) {
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, 6 * 3600);
  return n;
}

async function requeue(collectionId: string, delayMs: number, note: string | null) {
  await prisma.collection.updateMany({ where: { id: collectionId, status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "QUEUED", note } });
  await collectQueue.add(
    "collect",
    { collectionId },
    { jobId: `collect-${collectionId}-${Date.now()}`, delay: delayMs, removeOnComplete: true, removeOnFail: true, attempts: 1 },
  );
}

async function finish(collectionId: string, status: "COMPLETED" | "FAILED", data: { errorMessage?: string | null; note?: string | null }) {
  const res = await prisma.collection.updateMany({
    where: { id: collectionId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status, finishedAt: new Date(), ...data },
  });
  await redis.del(`gmp:collect:retry:${collectionId}`, `gmp:collect:noacc:${collectionId}`).catch(() => undefined);
  if (res.count) await notify({ type: "COLLECTION_DONE", collectionId });
}

export async function processCollection(collectionId: string, jobSignal?: AbortSignal) {
  // One run per collection, even if a stalled job and the reconciler both start one
  const runLock = await acquireOrderLock(redis, collectionId);
  if (!runLock) return;
  const runRenew = setInterval(() => void renewOrderLock(redis, collectionId, runLock).catch(() => undefined), 45_000);
  try {
    await runCollection(collectionId, jobSignal);
  } finally {
    clearInterval(runRenew);
    await releaseOrderLock(redis, collectionId, runLock).catch(() => undefined);
  }
}

async function runCollection(collectionId: string, jobSignal?: AbortSignal) {
  const col = await prisma.collection.findUnique({ where: { id: collectionId } });
  if (!col || !["QUEUED", "RUNNING"].includes(col.status)) return;
  if (control.draining) {
    await requeue(collectionId, 10_000, col.note);
    return;
  }
  const s = await getSettings();

  const picked = await pickAccount(s, col.accountId);
  if (!picked) {
    const n = await retryCounter(`gmp:collect:noacc:${collectionId}`);
    if (n > NO_ACCOUNT_RETRIES) {
      await finish(collectionId, "FAILED", { errorMessage: "اکانت آزادی برای جمع‌آوری پیدا نشد (همه مشغول، در استراحت یا به سقف عضویت رسیده‌اند)" });
      return;
    }
    await requeue(collectionId, 5 * 60_000, "منتظر اکانت آزاد");
    return;
  }
  const { accountId, token } = picked;
  const slot = await tryAcquireGlobalSlot(redis, s.maxConcurrentAccountsGlobal);
  if (!slot) {
    await releaseAccountLock(redis, accountId, token).catch(() => undefined);
    await requeue(collectionId, 60_000, "ظرفیت اتصال هم‌زمان پر است");
    return;
  }

  const started = await prisma.collection.updateMany({
    where: { id: collectionId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "RUNNING", accountId, startedAt: col.startedAt ?? new Date(), note: null, errorMessage: null },
  });
  if (!started.count) {
    await releaseAccountLock(redis, accountId, token).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    return;
  }

  const linked = linkSignals(jobSignal, control.drain.signal);
  const signal = linked.signal;
  const off = control.on(collectionId, (msg) => {
    if (msg.action === "cancel" || msg.action === "delete") linked.controller.abort("cancel");
  });
  let lockLost = false;
  const renew = setInterval(() => {
    void (async () => {
      try {
        if (!(await renewAccountLock(redis, accountId, token))) {
          lockLost = true;
          linked.controller.abort("account-lock");
        }
        await renewGlobalSlot(redis, slot);
        // A stop pressed in the panel while the control message was lost
        const now = await prisma.collection.findUnique({ where: { id: collectionId }, select: { status: true } });
        if (!now || now.status === "CANCELLED") linked.controller.abort("cancel");
      } catch {
        /* next tick */
      }
    })();
  }, 15_000);

  const account = await prisma.account.findUnique({ where: { id: accountId } });
  let client: TelegramClient | null = null;
  let entity: GroupEntity | null = null;
  let joinedByUs = col.joinedByUs;
  let dead = false;
  const counters = {
    scannedMessages: col.scannedMessages,
    seenUsers: col.seenUsers,
    collected: col.collected,
    duplicates: col.duplicates,
    skippedAdmins: col.skippedAdmins,
    skippedBots: col.skippedBots,
    skippedNoUsername: col.skippedNoUsername,
    skippedInactive: col.skippedInactive,
  };
  let offsetId = col.lastMessageId ?? 0;
  let note: string | null = null;

  try {
    if (!account || account.deletedAt) throw new CollectStop("اکانت انتخاب‌شده حذف شده است");
    client = createMtClient(account, s);
    await connectAccount(client, 45_000);
    if (signal.aborted) return;

    const group = await joinWithRetries(client, col.groupLink, s.maxJoinRetries);
    entity = group.entity;
    if (group.joinedNow) {
      await recordJoin(accountId, collectionId);
      joinedByUs = true;
    } else if (!joinedByUs) {
      // Left inside by an earlier order / collection of ours: leave it this time
      joinedByUs = await joinedByUsBefore(prisma, accountId, { groupRef: groupRefOf(entity), groupKey: col.groupKey }, { collectionId });
    }
    await prisma.collection.updateMany({
      where: { id: collectionId },
      data: { joinedByUs, groupRef: groupRefOf(entity), groupTitle: entity.title, groupAccessHash: accessHashOf(entity), leftAt: null },
    });
    if (entity instanceof Api.Channel && entity.broadcast) throw new CollectStop("این لینک یک کانال است؛ در کانال اعضا پیام نمی‌دهند");

    const [admins, hidden, ownAccounts] = await Promise.all([
      adminIds(client, entity),
      hiddenHistory(client, entity),
      prisma.account.findMany({ where: { telegramUserId: { not: null } }, select: { telegramUserId: true } }),
    ]);
    const own = new Set(ownAccounts.map((a) => a.telegramUserId!));
    if (hidden) note = "تاریخچه گروه برای عضو جدید مخفی است؛ فقط پیام‌های بعد از عضویت دیده می‌شود";
    const seen = new Set<string>();
    let floodSleeps = 0;

    while (counters.scannedMessages < col.maxMessages && !signal.aborted) {
      let res: Api.messages.TypeMessages;
      try {
        res = await mtCall(
          client,
          new Api.messages.GetHistory({ peer: entity, offsetId, offsetDate: 0, addOffset: 0, limit: PAGE, maxId: 0, minId: 0, hash: bigInt(0) }),
          { timeout: RPC_TIMEOUT_MS, floodSleepThreshold: 0 },
        );
      } catch (err) {
        const info = tgError(err);
        if (info.code === "FLOOD_WAIT" && (info.seconds ?? 60) <= MAX_FLOOD_SLEEP_SEC && floodSleeps < 5) {
          floodSleeps++;
          await sleep(((info.seconds ?? 30) + 1) * 1000, signal);
          continue;
        }
        if (info.code === "FLOOD_WAIT") {
          await applyFloodWait(accountId, info.seconds ?? 60);
          note = `محدودیت زمانی تلگرام (${info.seconds ?? "?"} ثانیه) — جمع‌آوری با همین مقدار تمام شد`;
          break;
        }
        throw err;
      }
      if (res instanceof Api.messages.MessagesNotModified) break;
      const messages = res.messages;
      if (!messages.length) break;
      const users = new Map<string, Api.User>();
      for (const u of res.users) if (u instanceof Api.User) users.set(u.id.toString(), u);

      // Senders, plus people added / joined in service messages
      const ids: string[] = [];
      for (const m of messages) {
        if ((m instanceof Api.Message || m instanceof Api.MessageService) && m.fromId instanceof Api.PeerUser) ids.push(m.fromId.userId.toString());
        if (m instanceof Api.MessageService && m.action instanceof Api.MessageActionChatAddUser) {
          for (const u of m.action.users) ids.push(u.toString());
        }
      }

      const candidates: CollectCandidate[] = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const u = users.get(id);
        if (!u) continue;
        counters.seenUsers++;
        if (u.bot) counters.skippedBots++;
        else if (admins.has(id) || own.has(id) || u.self || u.deleted || u.scam || u.fake || u.support) counters.skippedAdmins++;
        else {
          const username = usernameOf(u);
          if (!username) counters.skippedNoUsername++;
          else {
            const act = activityOf(u.status, col.activeDays);
            if (!act) counters.skippedInactive++;
            else candidates.push({ tgUserId: id, username, ...act });
          }
        }
      }
      if (candidates.length) {
        const stored = await storeCollected(prisma, collectionId, candidates);
        counters.collected += stored.inserted;
        counters.duplicates += stored.duplicates;
      }
      counters.scannedMessages += messages.length;
      offsetId = Math.min(...messages.map((m) => m.id));

      const saved = await prisma.collection.updateMany({
        where: { id: collectionId, status: "RUNNING" },
        data: { ...counters, lastMessageId: offsetId },
      });
      if (!saved.count) linked.controller.abort("cancel");
      if (col.maxUsers && counters.collected >= col.maxUsers) break;
      if (messages.length < PAGE) break;
      await sleep(randomBetween(1200, 2800), signal);
    }

    const reason = abortReason(signal);
    if (reason === "drain") {
      await requeue(collectionId, 10_000, "ورکر دوباره راه‌اندازی شد — ادامه از همان‌جا");
      return;
    }
    if (reason === "account-lock") {
      await requeue(collectionId, 30_000, "اتصال اکانت از دست رفت — ادامه از همان‌جا");
      return;
    }
    if (reason === "cancel") return; // the API already marked it CANCELLED
    if (counters.scannedMessages < 50 && !note) note = "پیام زیادی در تاریخچه گروه نبود";
    await finish(collectionId, "COMPLETED", { note });
  } catch (err) {
    if (err instanceof CollectStop) {
      await finish(collectionId, "FAILED", { errorMessage: err.message });
      return;
    }
    const info = tgError(err);
    const failure = accountFailureStatus(info);
    if (failure && account) {
      dead = true;
      await markAccountFailed(account, failure, info);
    }
    if (isFatalLinkError(info) || info.code === "INVITE_ADMIN_ONLY" || info.code === "USERS_TOO_MUCH") {
      await finish(collectionId, "FAILED", { errorMessage: `لینک گروه قابل استفاده نیست — ${TG_ERROR_FA[info.code] ?? info.code}` });
      return;
    }
    // Another account / a later try may work: dead account, network, flood on join
    if (failure || isTransientError(info) || info.code === "FLOOD_WAIT" || info.code === "CHANNELS_TOO_MUCH" || info.code === "CHANNEL_PRIVATE") {
      if (info.code === "FLOOD_WAIT") await applyFloodWait(accountId, info.seconds ?? 60).catch(() => undefined);
      const n = await retryCounter(`gmp:collect:retry:${collectionId}`);
      if (n <= NETWORK_RETRIES) {
        // The next try picks a different account when this one cannot work
        await prisma.collection.updateMany({ where: { id: collectionId }, data: { accountId: failure || info.code !== "TIMEOUT" ? null : accountId } });
        await requeue(collectionId, 2 * 60_000, `خطای موقت (${TG_ERROR_FA[info.code] ?? info.code}) — تلاش دوباره`);
        return;
      }
    }
    await finish(collectionId, "FAILED", { errorMessage: `${TG_ERROR_FA[info.code] ?? info.code}: ${info.message}`.slice(0, 500) });
  } finally {
    clearInterval(renew);
    off();
    linked.dispose();
    // Leave the group — after finishing, on stop, on errors. Never a group the account was in before.
    if (entity && joinedByUs && !dead) {
      let out = false;
      if (client && !lockLost) {
        try {
          await leaveGroup(client, entity);
          out = true;
        } catch (err) {
          if (["USER_NOT_PARTICIPANT", "CHANNEL_PRIVATE", "CHANNEL_INVALID"].includes(tgError(err).code)) out = true;
        }
      }
      if (out) {
        await prisma.collection.updateMany({ where: { id: collectionId }, data: { leftAt: new Date() } }).catch(() => undefined);
        await markLeftEverywhere(prisma, accountId, { groupRef: groupRefOf(entity), groupKey: col.groupKey }).catch(() => undefined);
      } else {
        // Background leave job (retries for hours, works with the stored group identity)
        await leaveQueue
          .add(
            ACCOUNT_JOB_NAMES.LEAVE,
            {
              accountId,
              orderId: collectionId,
              groupLink: col.groupLink,
              groupRef: groupRefOf(entity),
              accessHash: accessHashOf(entity),
            } satisfies LeaveGroupJobPayload,
            { jobId: `leave-${collectionId}-${accountId}`, delay: 5_000, removeOnComplete: true, removeOnFail: true, attempts: 20, backoff: { type: "custom" } },
          )
          .catch(() => undefined);
      }
    }
    await closeMtClient(client);
    await prisma.account.updateMany({ where: { id: accountId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    if (!lockLost) await releaseAccountLock(redis, accountId, token).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
  }
}

/** Collections QUEUED / RUNNING without a job (Redis restored, worker crash) get one again. */
export async function reconcileCollections() {
  const rows = await prisma.collection.findMany({ where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } });
  if (!rows.length) return;
  const jobs = await collectQueue.getJobs(["waiting", "delayed", "active", "prioritized"], 0, 1000);
  const covered = new Set(jobs.map((j) => j?.data?.collectionId).filter(Boolean));
  for (const r of rows) {
    if (covered.has(r.id)) continue;
    await collectQueue.add("collect", { collectionId: r.id }, { jobId: `collect-${r.id}-${Date.now()}`, removeOnComplete: true, removeOnFail: true, attempts: 1 });
  }
}

