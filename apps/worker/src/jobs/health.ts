import { prisma } from "@gmp/db";
import { createMtClient } from "../lib/teleproto";

export async function processAccountHealth(accountId: string) {
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) return;

  const client = await createMtClient(account.sessionString);
  try {
    await client.connect();
    if (!(await client.isUserAuthorized())) {
      await prisma.account.update({
        where: { id: accountId },
        data: {
          status: "DEAD_SESSION",
          statusReason: "Not authorized",
          lastHealthAt: new Date(),
        },
      });
      return;
    }

    const me = (await client.getMe()) as {
      id?: unknown;
      username?: string;
      phone?: string;
    };

    await prisma.account.update({
      where: { id: accountId },
      data: {
        status: account.status === "DISABLED" ? "DISABLED" : "ACTIVE",
        statusReason: null,
        telegramUserId: me.id != null ? String(me.id) : account.telegramUserId,
        username: me.username ?? account.username,
        phone: me.phone ?? account.phone,
        lastHealthAt: new Date(),
        floodWaitUntil: null,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.account.update({
      where: { id: accountId },
      data: {
        status: /AUTH_KEY|SESSION|DEACTIVATED/i.test(message) ? "DEAD_SESSION" : "DISABLED",
        statusReason: message.slice(0, 500),
        lastHealthAt: new Date(),
      },
    });
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* ignore */
    }
  }
}
