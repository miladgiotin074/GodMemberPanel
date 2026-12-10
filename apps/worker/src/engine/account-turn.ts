/**
 * One account's turn on an order. It claims a target *before* connecting, so an
 * account never joins the group unless there is work for it, then keeps
 * inviting until targets run out, its limits are reached, Telegram stops it or
 * the round is aborted — and leaves the group as soon as the turn is over.
 */
import {
  applyMemory,
  claimTarget,
  finalizeTarget,
  isTransientDbError,
  prisma,
  releaseTarget,
  releaseTurnClaims,
  type ClaimedTarget,
  type FinalStatus,
} from "@gmp/db";
import {
  accountFailureStatus,
  isFatalLinkError,
  isTransientError,
  MAX_TARGET_ATTEMPTS,
  TG_ERROR_FA,
  targetKey,
  tgError,
  TRANSIENTS_PER_ATTEMPT,
} from "@gmp/shared";
import { closeMtClient, connectAccount, createMtClient, phoneOf, type Api, type TelegramClient } from "@gmp/shared/mtproto";
import { logOrder, publishProgress } from "../lib/progress";
import { linkSignals, randomBetween, sleep, turnToken } from "../lib/utils";
import {
  applyContactBlock,
  applyFloodWait,
  applyPeerFlood,
  canAccountInvite,
  QUOTA_FA,
  recordContactImport,
  recordInviteSent,
  recordJoin,
} from "../lib/rate-limit";
import {
  acquireAccountLock,
  releaseAccountLock,
  releaseGlobalSlot,
  renewAccountLock,
  renewGlobalSlot,
  tryAcquireGlobalSlot,
} from "../lib/locks";
import { redis } from "../lib/redis";
import { notify, scheduleGroupLeave } from "../lib/queue";
import { codeError, inviteBlockReason, joinMaybeDone, joinWithRetries, leaveGroup, type GroupEntity, type JoinedGroup } from "./group";
import {
  accessHashOf,
  classifyInviteError,
  forgetContact,
  groupRefOf,
  inviteUser,
  resolveTarget,
  type InviteOutcome,
} from "./telegram";
import { recordSpamSignal } from "./breaker";
import { control } from "./control";
import {
  faReason,
  faTime,
  isMember,
  label,
  markAccountFailed,
  OrderStop,
  skipAccount,
  type OrderAccountRow,
  type RoundCtx,
  type Settings,
} from "./context";

/** Unknown failures in a row before an account rests for this order */
const MAX_ACCOUNT_STREAK = 3;
const STREAK_REST_MIN = 30;
/** Different accounts told "admins only" before the whole order stops */
const ADMIN_ONLY_ACCOUNTS_TO_STOP = 2;
const CONNECT_TIMEOUT_MS = 45_000;
/** Short flood waits slept through inside one turn (each slows the account down) */
const MAX_IN_TURN_FLOOD_SLEEPS = 2;
const MAX_DELAY_MULT = 4;
const CONFIG_ERRORS = new Set(["API_CREDENTIALS", "PROXY_NOT_CONFIGURED", "API_ID_INVALID", "API_ID_PUBLISHED_FLOOD", "CONNECTION_API_ID_INVALID"]);
/** Leave answers that prove the account is not in the group (any more) */
const NOT_INSIDE_CODES = new Set(["USER_NOT_PARTICIPANT", "CHANNEL_PRIVATE", "CHANNEL_INVALID", "CHAT_ID_INVALID", "PEER_ID_INVALID"]);

/** Telegram calls of a turn — replaceable in tests. */
export interface TelegramDeps {
  create(account: OrderAccountRow["account"], settings: Settings): TelegramClient;
  connect(client: TelegramClient, timeoutMs: number): Promise<Api.User>;
  join(client: TelegramClient, link: string, retries: number): Promise<JoinedGroup>;
  leave(client: TelegramClient, entity: GroupEntity): Promise<void>;
  resolve: typeof resolveTarget;
  invite: typeof inviteUser;
  forget: typeof forgetContact;
  close(client: TelegramClient | null): Promise<void>;
}

export const tg: TelegramDeps = {
  create: (account, settings) => createMtClient(account, settings),
  connect: (client, timeoutMs) => connectAccount(client, timeoutMs),
  join: (client, link, retries) => joinWithRetries(client, link, retries),
  leave: (client, entity) => leaveGroup(client, entity),
  resolve: resolveTarget,
  invite: inviteUser,
  forget: forgetContact,
  close: (client) => closeMtClient(client),
};

export function setTelegramDeps(deps: Partial<TelegramDeps>) {
  Object.assign(tg, deps);
}

function memoryOptions(ctx: RoundCtx) {
  const s = ctx.settings;
  const ignore = ctx.order.ignoreMemory;
  return {
    groupRef: ctx.order.groupRef,
    skipMembers: !ignore && s.memorySkipMembers,
    privacyDays: ignore ? 0 : s.memoryPrivacyDays,
    invalidDays: ignore ? 0 : s.memoryInvalidDays,
  };
}

/** First time the group is known in this order: store its identity once and apply the target memory. */
async function learnGroup(ctx: RoundCtx, entity: GroupEntity) {
  const ref = groupRefOf(entity);
  if (ctx.order.groupRef !== ref) {
    await prisma.order.updateMany({
      where: { id: ctx.orderId },
      data: { groupRef: ref, groupId: entity.id.toString(), groupTitle: entity.title },
    });
    if (ctx.order.groupRef) ctx.order.memoryAppliedAt = null;
    ctx.order.groupRef = ref;
  }
  if (ctx.order.memoryAppliedAt || ctx.memoryApplying) return;
  ctx.memoryApplying = true;
  try {
    // Only PENDING rows are touched; targets other turns hold stay theirs
    const res = await applyMemory(prisma, ctx.orderId, { ...memoryOptions(ctx), markApplied: true });
    ctx.order.memoryAppliedAt = new Date();
    const total = res.BLACKLISTED + res.KNOWN_MEMBER + res.KNOWN_PRIVACY + res.KNOWN_INVALID;
    if (total > 0) {
      await logOrder(
        ctx.orderId,
        `حافظه: ${total} هدف رد شد (از قبل عضو: ${res.KNOWN_MEMBER}، لیست سیاه: ${res.BLACKLISTED}، حریم خصوصی: ${res.KNOWN_PRIVACY}، نامعتبر: ${res.KNOWN_INVALID})`,
      );
    }
  } catch (err) {
    console.error(`[worker] memory for order ${ctx.orderId} failed`, (err as Error).message);
  } finally {
    ctx.memoryApplying = false;
  }
}

/** PEER_FLOOD / USER_RESTRICTED: count it; several accounts → the order (or the pool) waits. */
async function spamSignal(ctx: RoundCtx, accountId: string) {
  const trips = await recordSpamSignal(ctx.orderId, accountId, ctx.settings).catch(() => []);
  for (const trip of trips) {
    if (trip.scope === "order") {
      ctx.abort("breaker");
      await logOrder(
        ctx.orderId,
        `${trip.signals} اکانت پشت سر هم محدودیت اسپم گرفتند — سفارش تا ${faTime(trip.until, ctx.settings)} صبر می‌کند`,
        "warn",
      );
    } else {
      ctx.abort("pool-breaker");
      await logOrder(ctx.orderId, `محدودیت اسپم در چند سفارش — کل استخر تا ${faTime(trip.until, ctx.settings)} صبر می‌کند`, "warn");
    }
    await notify({ type: "BREAKER_TRIPPED", scope: trip.scope, orderId: ctx.orderId, until: trip.until.toISOString(), signals: trip.signals });
  }
}

async function leaveAfterTurn(
  ctx: RoundCtx,
  oa: OrderAccountRow,
  client: TelegramClient | null,
  group: JoinedGroup | null,
  opts: { lockLost: boolean; dead: boolean },
) {
  if (!group || !oa.joinedByUs || !ctx.settings.leaveAfterOrder) return;
  const accountId = oa.account.id;
  if (opts.dead) return; // a dead session cannot leave anything
  if (!client || opts.lockLost) {
    // Another process may hold the session now: the leave job takes the lock properly
    await scheduleGroupLeave(ctx.orderId, { groupLink: ctx.order.groupLink, accountIds: [accountId] }).catch(() => undefined);
    return;
  }
  const quick = control.draining || ctx.aborted;
  if (!quick && ctx.settings.leaveDelayMs > 0) await sleep(Math.min(ctx.settings.leaveDelayMs, 10_000));
  let out = false;
  try {
    await tg.leave(client, group.entity);
    out = true;
  } catch (err) {
    const info = tgError(err);
    if (NOT_INSIDE_CODES.has(info.code)) out = true;
    else if (!accountFailureStatus(info)) {
      await scheduleGroupLeave(ctx.orderId, { groupLink: ctx.order.groupLink, accountIds: [accountId] }).catch(() => undefined);
    }
  }
  if (out) {
    oa.leftAt = new Date();
    await prisma.orderAccount.updateMany({ where: { id: oa.id }, data: { leftAt: oa.leftAt } }).catch(() => undefined);
    await logOrder(ctx.orderId, `${label(oa.account)} از گروه خارج شد`);
  }
}

export async function runAccountTurn(ctx: RoundCtx, oa: OrderAccountRow): Promise<number> {
  const { orderId, settings } = ctx;
  const account = oa.account;
  const name = label(account);
  const wasMember = isMember(oa);

  const pre = await canAccountInvite(account.id, { needsJoin: !wasMember });
  if (!pre.ok) {
    await skipAccount(oa.id, pre.reason);
    return 0;
  }
  let phones = pre.phones;

  const lockToken = await acquireAccountLock(redis, account.id);
  if (!lockToken) {
    ctx.stats.busy++;
    await skipAccount(oa.id, "BUSY");
    return 0;
  }
  const slot = await tryAcquireGlobalSlot(redis, settings.maxConcurrentAccountsGlobal);
  if (!slot) {
    ctx.stats.noSlot++;
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    return 0;
  }

  // Work first, connection second: no target → no connect, no join.
  const token = turnToken();
  let held: ClaimedTarget | null = null;
  try {
    held = await claimTarget(prisma, orderId, token, { phones });
  } catch (err) {
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    throw err;
  }
  if (!held) {
    await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    return 0;
  }

  const turnCtl = new AbortController();
  const linked = linkSignals(ctx.signal, turnCtl.signal);
  const signal = linked.signal;
  let lockLost = false;
  const renewTimer = setInterval(() => {
    void (async () => {
      try {
        if (!(await renewAccountLock(redis, account.id, lockToken))) {
          lockLost = true;
          turnCtl.abort("account-lock");
        }
        if (!(await renewGlobalSlot(redis, slot))) turnCtl.abort("slot");
      } catch {
        /* Redis blip: next tick */
      }
    })();
  }, 30_000);

  let client: TelegramClient | null = null;
  let group: JoinedGroup | null = null;
  let processed = 0;
  let dead = false;
  const release = async (target: ClaimedTarget, opts: { burn?: boolean; transient?: boolean; code?: string; message?: string } = {}) =>
    releaseTarget(prisma, {
      orderId,
      targetId: target.id,
      token,
      accountId: account.id,
      maxAttempts: MAX_TARGET_ATTEMPTS,
      perAttempt: TRANSIENTS_PER_ATTEMPT,
      ...opts,
    });

  try {
    // ── connect + prove the login
    try {
      client = tg.create(account, settings);
      const me = await tg.connect(client, CONNECT_TIMEOUT_MS);
      ctx.stats.connected++;
      await prisma.account.updateMany({
        where: { id: account.id },
        data: {
          telegramUserId: String(me.id),
          ...(me.username ? { username: me.username } : {}),
          ...(phoneOf(me) ? { phone: phoneOf(me) } : {}),
          lastHealthAt: new Date(),
        },
      });
    } catch (err) {
      if (isTransientDbError(err)) throw err;
      const info = tgError(err);
      if (CONFIG_ERRORS.has(info.code)) throw new OrderStop("config", `${info.code}: ${info.message}`);
      const failure = accountFailureStatus(info);
      if (failure) {
        dead = true;
        await markAccountFailed(account, failure, info);
        await skipAccount(oa.id, failure, { lastError: info.code });
        await logOrder(orderId, `${name} قابل استفاده نیست — ${faReason(info)}`, "warn");
      } else {
        ctx.stats.networkFailures++;
        await skipAccount(oa.id, "NETWORK", { lastError: info.code });
        await logOrder(orderId, `اتصال ${name} برقرار نشد: ${info.message}`.slice(0, 400), "warn");
      }
      return 0;
    }

    // ── look the users up BEFORE joining, so the account spends as little time as
    //    possible inside the group. Up to N invites per turn (panel setting), then it leaves.
    const turnCap = Math.max(1, Math.min(ctx.order.invitesPerTurn ?? settings.invitesPerTurn, pre.remaining));
    type Ready = { target: ClaimedTarget; user: Api.User; contactImported: boolean; tgUserId: string };
    const ready: Ready[] = [];
    let streak = 0;
    let delayMult = 1;
    let floodSleeps = 0;
    let reconnected = false;
    let lookups = 0;

    /** A final result: counted once (lease-guarded), published, remembered */
    const record = async (target: ClaimedTarget, outcome: InviteOutcome, tgUserId: string | null) => {
      const status = outcome.status as FinalStatus;
      const counters = await finalizeTarget(prisma, {
        orderId,
        targetId: target.id,
        token,
        accountId: account.id,
        status,
        code: outcome.errorCode,
        message: outcome.errorMessage,
        tgUserId,
        memory: { groupRef: ctx.order.groupRef, key: targetKey(target) },
      });
      if (!counters) {
        await logOrder(orderId, `نتیجه ${target.value} ثبت نشد — این هدف دیگر در اختیار این اکانت نبود`, "warn");
      } else {
        processed++;
        await publishProgress(orderId, { counters });
      }
      await prisma.orderAccount.updateMany({
        where: { id: oa.id },
        data: { inviteCount: { increment: 1 }, ...(status === "SUCCESS" ? { addCount: { increment: 1 } } : {}), failStreak: 0 },
      });
      if (!outcome.sent) await prisma.account.updateMany({ where: { id: account.id }, data: { lastUsedAt: new Date() } });
      if (status === "SUCCESS" && ctx.addsLeft != null) {
        ctx.addsLeft--;
        if (ctx.addsLeft <= 0) ctx.abort("daily-cap");
      }
    };

    /** Unknown failure: the target goes back (one attempt used); 3 in a row rest the account */
    const unknownFailure = async (target: ClaimedTarget, outcome: InviteOutcome) => {
      const fate = await release(target, { burn: true, code: outcome.errorCode, message: outcome.errorMessage });
      if (fate === "failed") processed++;
      streak++;
      if (streak < MAX_ACCOUNT_STREAK) return false;
      const restUntil = new Date(Date.now() + STREAK_REST_MIN * 60_000);
      await prisma.orderAccount.updateMany({
        where: { id: oa.id },
        data: { restUntil, failStreak: streak, lastError: (outcome.errorCode ?? "").slice(0, 300) },
      });
      await logOrder(
        orderId,
        `${name}: ${streak} خطای پیاپی (${outcome.errorCode}) — تا ${faTime(restUntil, settings)} در این سفارش استراحت`.slice(0, 400),
        "warn",
      );
      return true;
    };

    /** One fresh connection before giving up the turn (avoids a leave + rejoin) */
    const reconnect = async () => {
      if (reconnected || signal.aborted) return false;
      reconnected = true;
      try {
        await tg.close(client);
        client = tg.create(account, settings);
        await tg.connect(client, CONNECT_TIMEOUT_MS);
        await logOrder(orderId, `ارتباط ${name} قطع و دوباره وصل شد`, "warn");
        return true;
      } catch {
        return false;
      }
    };

    while (held && ready.length < turnCap && lookups < turnCap * 3) {
      if (signal.aborted || (await ctx.shouldStop())) break;
      const target: ClaimedTarget = held;
      lookups++;
      let outcome: InviteOutcome | null = null;
      try {
        const resolved = await tg.resolve(client, target.value, target.kind);
        if (resolved.kind === "user") {
          if (resolved.contactImported) await recordContactImport(account.id, orderId);
          ready.push({ target, user: resolved.user, contactImported: resolved.contactImported, tgUserId: resolved.user.id.toString() });
          held = null;
        } else if (resolved.kind === "contact_limit") {
          const until = await applyContactBlock(account.id);
          phones = false;
          await logOrder(orderId, `${name} به سقف افزودن شماره رسید — تا ${faTime(until, settings)} فقط یوزرنیم`, "warn");
          await release(target);
          held = null;
        } else {
          // Settled without ever entering the group
          await record(target, { status: "INVALID", errorCode: resolved.code, errorMessage: resolved.message }, null);
          held = null;
          streak = 0;
        }
      } catch (err) {
        if (isTransientDbError(err)) throw err;
        outcome = classifyInviteError(err);
      }

      if (outcome) {
        switch (outcome.status) {
          case "ACCOUNT_FLOOD": {
            const secs = outcome.seconds ?? 60;
            if (secs <= settings.floodSleepThresholdSec && floodSleeps < MAX_IN_TURN_FLOOD_SLEEPS) {
              floodSleeps++;
              delayMult = Math.min(MAX_DELAY_MULT, delayMult * 2);
              await logOrder(orderId, `${name}: محدودیت زمانی ${secs} ثانیه — صبر و ادامه با سرعت کمتر`, "warn");
              await sleep((secs + 1) * 1000, signal);
              continue; // same target
            }
            const until = await applyFloodWait(account.id, secs);
            await skipAccount(oa.id, "FLOOD_WAIT", { lastError: `FLOOD_WAIT_${secs}` });
            await logOrder(orderId, `${name} فلود شد (${secs} ثانیه) — تا ${faTime(until, settings)} استراحت`, "warn");
            return processed;
          }
          case "ACCOUNT_PEER_FLOOD":
            await applyPeerFlood(account.id, outcome.errorCode);
            await skipAccount(oa.id, "COOLING", { lastError: outcome.errorCode });
            await logOrder(orderId, `${name} محدودیت اسپم گرفت (${outcome.errorCode}) — موقتاً کنار گذاشته شد`, "warn");
            await spamSignal(ctx, account.id);
            return processed;
          case "ACCOUNT_DEAD":
            throw codeError(outcome.errorCode || "SESSION_DEAD", outcome.errorMessage || "dead");
          case "TRANSIENT": {
            if (await reconnect()) continue; // same target
            const fate = await release(target, { transient: true, code: outcome.errorCode, message: outcome.errorMessage });
            held = null;
            if (fate === "failed") processed++;
            ctx.stats.networkFailures++;
            await skipAccount(oa.id, "NETWORK", { lastError: outcome.errorCode });
            await logOrder(orderId, `قطعی ارتباط ${name}: ${outcome.errorMessage ?? outcome.errorCode}`.slice(0, 400), "warn");
            return processed;
          }
          case "INVALID":
          case "PRIVACY":
            await record(target, outcome, null);
            held = null;
            break;
          default:
            held = null;
            if (await unknownFailure(target, outcome)) return processed;
        }
      }

      if (ready.length >= turnCap || signal.aborted) break;
      held = await claimTarget(prisma, orderId, token, { phones });
      if (held) await sleep(randomBetween(600, 1800) * delayMult, signal);
    }

    // Nobody left to invite: the account never enters the group
    if (!ready.length || signal.aborted || (await ctx.shouldStop())) return processed;

    // ── join the group (or confirm membership)
    if (!wasMember) await sleep(settings.joinDelayMs, signal);
    if (signal.aborted || (await ctx.shouldStop())) return processed;
    try {
      group = await tg.join(client, ctx.order.groupLink, settings.maxJoinRetries);
    } catch (err) {
      const info = tgError(err);
      if (joinMaybeDone(err)) {
        // The join request went out but no answer came: it may be inside — count it and make sure it leaves
        await recordJoin(account.id, orderId);
        await prisma.orderAccount.updateMany({ where: { id: oa.id }, data: { joinedByUs: true } }).catch(() => undefined);
        oa.joinedByUs = true;
        if (settings.leaveAfterOrder) {
          await scheduleGroupLeave(orderId, { groupLink: ctx.order.groupLink, accountIds: [account.id] }).catch(() => undefined);
        }
      }
      if (isFatalLinkError(info)) throw new OrderStop("link", faReason(info));
      if (info.code === "USERS_TOO_MUCH") throw new OrderStop("full", faReason(info));
      if (info.code === "INVITE_ADMIN_ONLY") throw new OrderStop("rights", faReason(info));
      const failure = accountFailureStatus(info);
      if (failure) {
        dead = true;
        await markAccountFailed(account, failure, info);
        await skipAccount(oa.id, failure, { lastError: info.code });
      } else if (info.code === "FLOOD_WAIT") {
        await applyFloodWait(account.id, info.seconds ?? 60);
        await skipAccount(oa.id, "FLOOD_WAIT", { lastError: info.code });
      } else if (info.code === "PEER_FLOOD" || info.code === "USER_RESTRICTED") {
        await applyPeerFlood(account.id, info.code);
        await skipAccount(oa.id, "COOLING", { lastError: info.code });
        await spamSignal(ctx, account.id);
      } else if (isTransientError(info)) {
        ctx.stats.networkFailures++;
        await skipAccount(oa.id, "NETWORK", { lastError: info.code });
      } else {
        // CHANNELS_TOO_MUCH, CHANNEL_PRIVATE (banned in the group)… — not this order
        await skipAccount(oa.id, `JOIN_FAILED: ${info.code}`, { lastError: info.code });
      }
      await logOrder(orderId, `عضویت ${name} در گروه ناموفق بود — ${faReason(info)}`, "warn");
      return processed;
    }

    if (group.joinedNow) await recordJoin(account.id, orderId);
    // Once this order made the account join, it stays "ours" (also after a leave that failed)
    const joinedByUs = group.joinedNow || oa.joinedByUs;
    const joinedAt = wasMember && oa.joinedAt ? oa.joinedAt : new Date();
    await prisma.orderAccount.updateMany({
      where: { id: oa.id },
      data: { joinedAt, leftAt: null, joinedByUs, skipReason: null, groupAccessHash: accessHashOf(group.entity) },
    });
    oa.joinedAt = joinedAt;
    oa.leftAt = null;
    oa.joinedByUs = joinedByUs;
    if (group.joinedNow) await logOrder(orderId, `${name} وارد گروه شد`);

    await learnGroup(ctx, group.entity);

    // Members may not add people here (and this account is no admin): stop before more accounts join
    const blocked = inviteBlockReason(group.entity);
    if (blocked) throw new OrderStop("rights", TG_ERROR_FA[blocked] ?? blocked);

    // ── invite the looked-up users one by one, then leave (finally)
    for (let i = 0; i < ready.length; i++) {
      const item = ready[i];
      held = item.target; // given back if the turn stops here
      if (i > 0) await sleep(randomBetween(settings.inviteDelayMinMs, settings.inviteDelayMaxMs) * delayMult, signal);
      if (signal.aborted || (await ctx.shouldStop())) break;

      const outcome = await tg.invite(client, group.entity, item.user);
      if (item.contactImported && outcome.status !== "ACCOUNT_FLOOD" && outcome.status !== "TRANSIENT") await tg.forget(client, item.user);
      if (outcome.sent) {
        // Counted whatever happens to the result: the request reached Telegram
        await recordInviteSent(account.id, orderId, { added: outcome.status === "SUCCESS", failed: outcome.status === "FAILED" }).catch(
          (err) => console.error("[worker] recordInviteSent failed", (err as Error).message),
        );
      }

      switch (outcome.status) {
        case "ACCOUNT_FLOOD": {
          const secs = outcome.seconds ?? 60;
          if (secs <= settings.floodSleepThresholdSec && floodSleeps < MAX_IN_TURN_FLOOD_SLEEPS) {
            floodSleeps++;
            delayMult = Math.min(MAX_DELAY_MULT, delayMult * 2);
            await logOrder(orderId, `${name}: محدودیت زمانی ${secs} ثانیه — صبر و ادامه با سرعت کمتر`, "warn");
            await sleep((secs + 1) * 1000, signal);
            i--; // same user again
            continue;
          }
          const until = await applyFloodWait(account.id, secs);
          await skipAccount(oa.id, "FLOOD_WAIT", { lastError: `FLOOD_WAIT_${secs}` });
          await logOrder(orderId, `${name} فلود شد (${secs} ثانیه) — تا ${faTime(until, settings)} استراحت`, "warn");
          return processed;
        }
        case "ACCOUNT_PEER_FLOOD":
          await applyPeerFlood(account.id, outcome.errorCode);
          await skipAccount(oa.id, "COOLING", { lastError: outcome.errorCode });
          await logOrder(orderId, `${name} محدودیت اسپم گرفت (${outcome.errorCode}) — موقتاً کنار گذاشته شد`, "warn");
          await spamSignal(ctx, account.id);
          return processed;
        case "ACCOUNT_NO_RIGHTS": {
          await skipAccount(oa.id, `NO_INVITE_RIGHTS: ${outcome.errorCode}`, { lastError: outcome.errorCode });
          await logOrder(
            orderId,
            `${name} اجازه دعوت در این گروه را ندارد — ${TG_ERROR_FA[outcome.errorCode ?? ""] ?? outcome.errorCode}`,
            "warn",
          );
          if (outcome.errorCode === "CHAT_ADMIN_REQUIRED") {
            // Several accounts told the same thing → it is the group, not the account
            const hits = await prisma.orderAccount.count({ where: { orderId, skipReason: "NO_INVITE_RIGHTS: CHAT_ADMIN_REQUIRED" } });
            if (hits >= ADMIN_ONLY_ACCOUNTS_TO_STOP) throw new OrderStop("rights", TG_ERROR_FA.INVITE_ADMIN_ONLY);
          }
          return processed;
        }
        case "GROUP_FULL":
          throw new OrderStop("full", TG_ERROR_FA.USERS_TOO_MUCH);
        case "ACCOUNT_DEAD":
          throw codeError(outcome.errorCode || "SESSION_DEAD", outcome.errorMessage || "dead");
        case "TRANSIENT": {
          // The looked-up user stays valid on a fresh connection of the same account
          if (await reconnect()) {
            i--;
            continue;
          }
          const fate = await release(item.target, { transient: true, code: outcome.errorCode, message: outcome.errorMessage });
          held = null;
          if (fate === "failed") processed++;
          ctx.stats.networkFailures++;
          await skipAccount(oa.id, "NETWORK", { lastError: outcome.errorCode });
          await logOrder(orderId, `قطعی ارتباط ${name}: ${outcome.errorMessage ?? outcome.errorCode}`.slice(0, 400), "warn");
          return processed;
        }
        case "FAILED":
          held = null;
          if (await unknownFailure(item.target, outcome)) return processed;
          break;
        default:
          streak = 0;
          await record(item.target, outcome, item.tgUserId);
          held = null;
      }
    }

    if (ready.length >= turnCap) await logOrder(orderId, `${name} به سقف ${turnCap} دعوت در هر نوبت رسید — خروج از گروه`);
    return processed;
  } catch (err) {
    if (err instanceof OrderStop) {
      // Tell the accounts working in parallel to stop right away
      ctx.fail(err);
      return processed;
    }
    if (isTransientDbError(err)) {
      await logOrder(orderId, `خطای موقت پایگاه داده در نوبت ${name} — بعداً ادامه می‌دهد`, "warn");
      return processed;
    }
    const info = tgError(err);
    const failure = accountFailureStatus(info);
    if (failure) {
      dead = true;
      await markAccountFailed(account, failure, info);
      await skipAccount(oa.id, failure, { lastError: info.code });
      await logOrder(orderId, `${name} از دسترس خارج شد — ${faReason(info)}`, "error");
    } else {
      await logOrder(orderId, `خطای اکانت ${name}: ${info.code} ${info.message}`.slice(0, 500), "error");
    }
    return processed;
  } finally {
    clearInterval(renewTimer);
    linked.dispose();
    if (held) await release(held).catch(() => undefined);
    await releaseTurnClaims(prisma, orderId, token).catch(() => undefined);

    // Leave as soon as this account's turn is over — done, limited, flooded or failed.
    // Groups the account was already in before the order are never left.
    await leaveAfterTurn(ctx, oa, client, group, { lockLost, dead }).catch((err) =>
      console.error("[worker] leave after turn failed", (err as Error).message),
    );
    await tg.close(client);
    if (!lockLost) await releaseAccountLock(redis, account.id, lockToken).catch(() => undefined);
    await releaseGlobalSlot(redis, slot).catch(() => undefined);
    if (processed > 0) await logOrder(orderId, `${name} کارش در این دور تمام شد (${processed} مورد)`);
    ctx.stats.processed += processed;
    if (client && !ctx.aborted) await sleep(settings.accountSwitchDelayMs, ctx.signal);
  }
}
