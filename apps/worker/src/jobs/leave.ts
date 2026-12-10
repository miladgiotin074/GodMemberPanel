import { markLeftEverywhere, prisma } from "@gmp/db";
import { accountFailureStatus, groupKeyOf, LOCK_KEYS, TG_ERROR_FA, tgError, type LeaveGroupJobPayload } from "@gmp/shared";
import { closeMtClient, connectAccount, createMtClient } from "../lib/teleproto";
import { acquireAccountLock, releaseAccountLock, renewAccountLock } from "../lib/locks";
import { redis } from "../lib/redis";
import { findGroupInDialogs, findMemberGroup, leaveByRef, leaveGroup, type GroupEntity } from "../engine/group";
import { logOrder } from "../lib/progress";

export class RetryLater extends Error {}

/** Answers that prove the account is not in the group (any more) */
const NOT_INSIDE_CODES = new Set(["USER_NOT_PARTICIPANT", "CHANNEL_PRIVATE", "CHANNEL_INVALID", "CHAT_ID_INVALID", "PEER_ID_INVALID"]);

/**
 * Take an account out of an order's group when its own leave right after its
 * turn did not go through (or the order was cancelled / deleted). Uses the
 * stored group identity, so a revoked invite link does not matter. Throws
 * RetryLater (BullMQ backs off, up to ~30 min between tries) while the account
 * is busy or Telegram is unreachable.
 */
export async function processLeaveGroup({ accountId, orderId, groupLink, groupRef, accessHash: jobHash }: LeaveGroupJobPayload) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true, groupRef: true } });
  let accessHash: string | null = jobHash ?? null;
  if (order) {
    // Already out (left by the worker), or a group the account was in before the order
    const oa = await prisma.orderAccount.findFirst({
      where: { orderId, accountId },
      select: { leftAt: true, joinedByUs: true, groupAccessHash: true },
    });
    if (!oa || oa.leftAt || !oa.joinedByUs) return;
    accessHash = oa.groupAccessHash ?? accessHash;
  }

  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account || account.status === "DEAD_SESSION" || account.status === "BANNED") return;

  const lock = await acquireAccountLock(redis, accountId);
  if (!lock) throw new RetryLater("Account is busy");

  const renew = setInterval(() => void renewAccountLock(redis, accountId, lock).catch(() => undefined), 30_000);
  // orderId is a collection id for collector accounts
  const markLeft = async () => {
    await prisma.orderAccount.updateMany({ where: { orderId, accountId }, data: { leftAt: new Date() } });
    await prisma.collection.updateMany({ where: { id: orderId, accountId }, data: { leftAt: new Date() } });
    // Out of the group = out for every order / collection of ours in it
    await markLeftEverywhere(prisma, accountId, { groupRef: order?.groupRef ?? groupRef ?? null, groupKey: groupKeyOf(groupLink) });
  };
  let client: Awaited<ReturnType<typeof createMtClient>> | null = null;
  try {
    client = await createMtClient(account);
    await connectAccount(client);
    const ref = order?.groupRef ?? groupRef ?? null;
    let left = false;
    if (ref && (ref.startsWith("chat:") || accessHash)) {
      await leaveByRef(client, ref, accessHash);
      left = true;
    } else {
      // Older rows: by the link, or — when the link no longer works — among the account's chats
      let entity: GroupEntity | null = null;
      try {
        entity = await findMemberGroup(client, groupLink);
      } catch (err) {
        if (!ref) throw err;
      }
      if (!entity && ref) entity = await findGroupInDialogs(client, ref);
      if (entity) {
        await leaveGroup(client, entity);
        left = true;
      }
    }
    await markLeft();
    if (left && order) {
      await logOrder(orderId, `${account.phone || account.username || accountId.slice(0, 8)} از گروه خارج شد`);
    }
  } catch (err) {
    if (err instanceof RetryLater) throw err;
    const info = tgError(err);
    const dead = accountFailureStatus(info);
    if (dead) {
      const reason = `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500);
      await prisma.account.update({ where: { id: accountId }, data: { status: dead, statusReason: reason } });
      await redis
        .rpush(
          LOCK_KEYS.accountsLost,
          JSON.stringify({ id: accountId, name: account.phone || account.username || accountId.slice(0, 8), status: dead, reason }),
        )
        .catch(() => undefined);
      return;
    }
    // Telegram confirms the account is not inside (kicked, banned, group gone)
    if (NOT_INSIDE_CODES.has(info.code)) {
      await markLeft();
      return;
    }
    throw new RetryLater(`${info.code}: ${info.message}`);
  } finally {
    clearInterval(renew);
    await closeMtClient(client);
    await releaseAccountLock(redis, accountId, lock).catch(() => undefined);
  }
}

/** 1, 2, 4 … minutes, capped at 30 minutes between tries (20 tries ≈ 8 hours). */
export function leaveBackoff(attemptsMade: number) {
  return Math.min(60_000 * 2 ** Math.max(0, attemptsMade - 1), 30 * 60_000);
}
