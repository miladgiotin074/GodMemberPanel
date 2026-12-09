import { prisma } from "@gmp/db";
import { accountFailureStatus, RUNNABLE_ORDER_STATUSES, TG_ERROR_FA, tgError, type LeaveGroupJobPayload, type OrderStatus } from "@gmp/shared";
import { closeMtClient, connectAccount, createMtClient } from "../lib/teleproto";
import { acquireAccountLock, releaseAccountLock } from "../lib/locks";
import { redis } from "../lib/redis";
import { findMemberGroup, leaveGroup } from "../engine/group";
import { logOrder } from "../lib/progress";

class RetryLater extends Error {}

/**
 * Leave the group of a finished order. Throws RetryLater (BullMQ backs off and
 * retries) while the account is busy or Telegram is unreachable.
 */
export async function processLeaveGroup({ accountId, orderId, groupLink }: LeaveGroupJobPayload) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  // Resumed / retried meanwhile — the account may be needed again
  if (order && (RUNNABLE_ORDER_STATUSES.includes(order.status as OrderStatus) || order.status === "PAUSED")) return;

  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account || account.status === "DEAD_SESSION" || account.status === "BANNED") return;

  const lock = await acquireAccountLock(redis, accountId);
  if (!lock) throw new RetryLater("Account is busy");

  let client: Awaited<ReturnType<typeof createMtClient>> | null = null;
  try {
    client = await createMtClient(account);
    await connectAccount(client);
    const entity = await findMemberGroup(client, groupLink);
    if (entity) await leaveGroup(client, entity);
    await prisma.orderAccount.updateMany({ where: { orderId, accountId }, data: { leftAt: new Date() } });
    if (entity && order) {
      await logOrder(orderId, `${account.phone || account.username || accountId.slice(0, 8)} از گروه خارج شد`).catch(() => undefined);
    }
  } catch (err) {
    const info = tgError(err);
    const dead = accountFailureStatus(info);
    if (dead) {
      await prisma.account.update({
        where: { id: accountId },
        data: { status: dead, statusReason: `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500) },
      });
      return;
    }
    // Group gone / link revoked / banned from it: nothing left to leave
    if (["INVITE_HASH_EXPIRED", "INVITE_HASH_INVALID", "USERNAME_NOT_OCCUPIED", "CHANNEL_PRIVATE", "LINK_INVALID", "CHANNEL_INVALID"].includes(info.code)) {
      await prisma.orderAccount.updateMany({ where: { orderId, accountId }, data: { leftAt: new Date() } });
      return;
    }
    throw new RetryLater(`${info.code}: ${info.message}`);
  } finally {
    await closeMtClient(client);
    await releaseAccountLock(redis, accountId, lock).catch(() => undefined);
  }
}
