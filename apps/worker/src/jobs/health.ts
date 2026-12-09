import { prisma } from "@gmp/db";
import { accountFailureStatus, statusAfterHealthyCheck, TG_ERROR_FA, tgError } from "@gmp/shared";
import { closeMtClient, connectAccount, createMtClient, getFreezeInfo, phoneOf } from "../lib/teleproto";
import { acquireAccountLock, releaseAccountLock } from "../lib/locks";
import { redis } from "../lib/redis";

/**
 * Background session check. Dead / banned / frozen sessions are flagged;
 * network or proxy errors only update statusReason (they say nothing about the
 * account). A running flood wait / cooldown and a manual DISABLED are kept.
 * Accounts busy in an order are skipped — the order run is a live check anyway,
 * and a second connection on the same auth key risks AUTH_KEY_DUPLICATED.
 */
export async function processAccountHealth(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) return;

  const lock = await acquireAccountLock(redis, accountId);
  if (!lock) return;

  const now = new Date();
  let client: Awaited<ReturnType<typeof createMtClient>> | null = null;
  try {
    client = await createMtClient(account);
    const me = await connectAccount(client);
    const freeze = await getFreezeInfo(client);
    const kept = freeze.frozen
      ? {
          status: "BANNED" as const,
          statusReason: `ACCOUNT_FROZEN: اکانت فریز شده${freeze.until ? ` تا ${freeze.until.toISOString().slice(0, 10)}` : ""}`,
        }
      : statusAfterHealthyCheck(account, now);

    await prisma.account.update({
      where: { id: accountId },
      data: {
        ...kept,
        telegramUserId: me.id != null ? String(me.id) : account.telegramUserId,
        username: me.username ?? account.username,
        phone: phoneOf(me) ?? account.phone,
        lastHealthAt: now,
      },
    });
  } catch (err) {
    const info = tgError(err);
    const failure = accountFailureStatus(info);
    await prisma.account.update({
      where: { id: accountId },
      data: {
        ...(failure ? { status: failure } : {}),
        statusReason: `${info.code}: ${TG_ERROR_FA[info.code] ?? info.message}`.slice(0, 500),
        lastHealthAt: now,
      },
    });
  } finally {
    await closeMtClient(client);
    await releaseAccountLock(redis, accountId, lock).catch(() => undefined);
  }
}
