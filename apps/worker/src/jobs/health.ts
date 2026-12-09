import { prisma, type AccountStatus } from "@gmp/db";
import { accountFailureStatus, tgError } from "@gmp/shared";
import { createMtClient } from "../lib/teleproto";
import { withTimeout } from "../lib/utils";

const TIMEOUT_MS = 45_000;

/**
 * Background session check. Dead / banned sessions are flagged; network or
 * proxy errors only update statusReason (they say nothing about the account).
 * A running flood wait / cooldown and a manual DISABLED are preserved.
 */
export async function processAccountHealth(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) return;

  const now = new Date();
  const client = await createMtClient(account.sessionString);
  try {
    await withTimeout(client.connect(), TIMEOUT_MS, "Telegram connection");
    if (!(await withTimeout(client.isUserAuthorized(), TIMEOUT_MS, "Authorization check"))) {
      await prisma.account.update({
        where: { id: accountId },
        data: { status: "DEAD_SESSION", statusReason: "Session is no longer authorized", lastHealthAt: now },
      });
      return;
    }

    const me = (await withTimeout(client.getMe(), TIMEOUT_MS, "getMe")) as {
      id?: unknown;
      username?: string;
      phone?: string;
    };

    let status: AccountStatus = "ACTIVE";
    let statusReason: string | null = null;
    if (account.status === "DISABLED") {
      status = "DISABLED";
      statusReason = account.statusReason;
    } else if (account.floodWaitUntil && account.floodWaitUntil > now) {
      status = "FLOOD_WAIT";
      statusReason = account.statusReason;
    } else if (account.coolingUntil && account.coolingUntil > now) {
      status = "COOLING";
      statusReason = account.statusReason;
    }

    await prisma.account.update({
      where: { id: accountId },
      data: {
        status,
        statusReason,
        telegramUserId: me.id != null ? String(me.id) : account.telegramUserId,
        username: me.username ?? account.username,
        phone: me.phone ? (me.phone.startsWith("+") ? me.phone : `+${me.phone}`) : account.phone,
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
        statusReason: `${info.code}: ${info.message}`.slice(0, 500),
        lastHealthAt: now,
      },
    });
  } finally {
    try {
      await withTimeout(client.disconnect(), 10_000, "Disconnect");
    } catch {
      /* ignore */
    }
  }
}
