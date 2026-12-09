import bigInt from "big-integer";
import { prisma } from "@gmp/db";
import { Api, createMtClient, TelegramClient } from "../lib/teleproto";
import { getSettings } from "../lib/settings";
import { logOrder, publishProgress } from "../lib/progress";
import { parseGroupLink, randomBetween, sleep } from "../lib/utils";
import {
  applyFloodWait,
  applyPeerFlood,
  bumpInviteCounters,
  canAccountInvite,
} from "../lib/rate-limit";
import {
  acquireAccountLock,
  releaseAccountLock,
  renewAccountLock,
  tryAcquireGlobalSlot,
  releaseGlobalSlot,
} from "../lib/locks";
import { redis } from "../lib/redis";
import { requeueOrder } from "../lib/queue";
import { attachMoreAccounts } from "../lib/pool";

type InviteStatus =
  | "SUCCESS"
  | "ALREADY_MEMBER"
  | "PRIVACY"
  | "INVALID"
  | "FLOOD"
  | "SKIPPED"
  | "FAILED";

async function isCancelledOrPaused(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  return !order || order.status === "CANCELLED" || order.status === "PAUSED";
}

/** Atomically claim next PENDING target (safe for parallel account workers) */
async function claimNextTarget(orderId: string) {
  return prisma.$transaction(async (tx) => {
    const t = await tx.orderTarget.findFirst({
      where: { orderId, status: "PENDING" },
      orderBy: { createdAt: "asc" },
    });
    if (!t) return null;
    const res = await tx.orderTarget.updateMany({
      where: { id: t.id, status: "PENDING" },
      data: { status: "CLAIMED" },
    });
    if (res.count === 0) return null;
    return t;
  });
}

async function releaseClaim(targetId: string) {
  await prisma.orderTarget.updateMany({
    where: { id: targetId, status: "CLAIMED" },
    data: { status: "PENDING" },
  });
}

async function resolveEntity(client: TelegramClient, link: string) {
  const parsed = parseGroupLink(link);
  if (parsed.username) return client.getEntity(parsed.username);
  if (parsed.hash) {
    try {
      const updates = await client.invoke(
        new Api.messages.ImportChatInvite({ hash: parsed.hash }),
      );
      const anyUpdates = updates as { chats?: unknown[] };
      if (anyUpdates.chats?.[0]) return anyUpdates.chats[0];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/already|USER_ALREADY_PARTICIPANT/i.test(msg)) {
        const check = await client.invoke(new Api.messages.CheckChatInvite({ hash: parsed.hash }));
        if (check.className === "ChatInviteAlready" && "chat" in check) {
          return (check as { chat: unknown }).chat;
        }
        throw err;
      }
      const check = await client.invoke(new Api.messages.CheckChatInvite({ hash: parsed.hash }));
      if ("chat" in check) return (check as { chat: unknown }).chat;
    }
  }
  return client.getEntity(link.replace(/^@/, ""));
}

async function joinGroup(client: TelegramClient, link: string) {
  const parsed = parseGroupLink(link);
  try {
    if (parsed.hash) {
      try {
        await client.invoke(new Api.messages.ImportChatInvite({ hash: parsed.hash }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/already|USER_ALREADY_PARTICIPANT/i.test(msg)) throw err;
      }
    } else if (parsed.username) {
      await client.invoke(new Api.channels.JoinChannel({ channel: parsed.username }));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/already|USER_ALREADY_PARTICIPANT/i.test(msg)) throw err;
  }
  return resolveEntity(client, link);
}

async function leaveGroup(client: TelegramClient, entity: unknown) {
  try {
    await client.invoke(new Api.channels.LeaveChannel({ channel: entity as never }));
  } catch {
    try {
      const id = (entity as { id?: number | string | bigint })?.id;
      if (id == null) return;
      await client.invoke(
        new Api.messages.DeleteChatUser({ chatId: id as never, userId: "me" as never }),
      );
    } catch {
      /* ignore */
    }
  }
}

async function importPhoneContact(client: TelegramClient, phone: string) {
  const clean = phone.replace(/[^\d+]/g, "");
  const result = await client.invoke(
    new Api.contacts.ImportContacts({
      contacts: [
        new Api.InputPhoneContact({
          clientId: bigInt(Date.now()),
          phone: clean,
          firstName: "U",
          lastName: clean.slice(-4),
        }),
      ],
    }),
  );
  const users = (result as { users?: unknown[] }).users || [];
  return users[0] || null;
}

async function resolveTarget(client: TelegramClient, value: string, kind: "USERNAME" | "PHONE") {
  if (kind === "PHONE") return importPhoneContact(client, value);
  try {
    return await client.getEntity(value.replace(/^@/, ""));
  } catch {
    return null;
  }
}

async function inviteUser(
  client: TelegramClient,
  entity: unknown,
  user: unknown,
): Promise<{ status: InviteStatus; errorCode?: string; errorMessage?: string }> {
  try {
    await client.invoke(
      new Api.channels.InviteToChannel({
        channel: entity as never,
        users: [user as never],
      }),
    );
    return { status: "SUCCESS" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const upper = message.toUpperCase();
    if (upper.includes("FLOOD_WAIT")) {
      const match = message.match(/(\d+)/);
      return { status: "FLOOD", errorCode: "FLOOD_WAIT", errorMessage: match?.[1] || message };
    }
    if (upper.includes("PEER_FLOOD")) {
      return { status: "FLOOD", errorCode: "PEER_FLOOD", errorMessage: message };
    }
    if (upper.includes("USER_PRIVACY") || upper.includes("PRIVACY")) {
      return { status: "PRIVACY", errorCode: "PRIVACY", errorMessage: message };
    }
    if (/USER_ALREADY_PARTICIPANT|ALREADY_PARTICIPANT|ALREADY_MEMBER/i.test(upper)) {
      return { status: "ALREADY_MEMBER", errorCode: "ALREADY", errorMessage: message };
    }
    if (
      /USER_NOT_MUTUAL_CONTACT|CHAT_MEMBER_ADD_FAILED|USER_CHANNELS_TOO_MUCH|USER_ID_INVALID|USERNAME_NOT_OCCUPIED|USERNAME_INVALID/i.test(
        upper,
      )
    ) {
      return {
        status: "INVALID",
        errorCode: upper.split(":")[0]?.trim() || "INVALID",
        errorMessage: message,
      };
    }
    if (/CHAT_ADMIN_REQUIRED|INVITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|CHAT_WRITE_FORBIDDEN/i.test(upper)) {
      return { status: "SKIPPED", errorCode: "NO_INVITE_RIGHTS", errorMessage: message };
    }
    return { status: "FAILED", errorCode: "UNKNOWN", errorMessage: message };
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
    prisma.orderTarget.update({
      where: { id: opts.targetId },
      data: { status: opts.status },
    }),
    prisma.order.update({
      where: { id: opts.orderId },
      data:
        opts.status === "SUCCESS" || opts.status === "ALREADY_MEMBER"
          ? { successCount: { increment: 1 } }
          : opts.status === "SKIPPED"
            ? { skippedCount: { increment: 1 } }
            : { failedCount: { increment: 1 } },
    }),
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

async function runAccountWorker(opts: {
  orderId: string;
  groupLink: string;
  oa: OrderAccountRow;
}) {
  const { orderId, groupLink, oa } = opts;
  const account = oa.account;
  const settings = await getSettings();

  const lockToken = await acquireAccountLock(redis, account.id);
  if (!lockToken) {
    await logOrder(orderId, `Account ${account.phone || account.id} locked by another job — skip`, "warn");
    return;
  }

  const gotSlot = await tryAcquireGlobalSlot(redis, settings.maxConcurrentAccountsGlobal);
  if (!gotSlot) {
    await releaseAccountLock(redis, account.id, lockToken);
    await logOrder(orderId, `Global concurrency full — skip ${account.phone || account.id}`, "warn");
    return;
  }

  const renewTimer = setInterval(() => {
    void renewAccountLock(redis, account.id, lockToken);
  }, 40_000);

  let client: TelegramClient | null = null;
  try {
    const can = await canAccountInvite(account.id);
    if (!can.ok) {
      await prisma.orderAccount.update({
        where: { id: oa.id },
        data: { skipped: true, skipReason: can.reason || "unavailable" },
      });
      return;
    }

    client = await createMtClient(account.sessionString);
    await client.connect();
    if (!(await client.isUserAuthorized())) {
      await prisma.account.update({
        where: { id: account.id },
        data: { status: "DEAD_SESSION", statusReason: "Not authorized" },
      });
      await prisma.orderAccount.update({
        where: { id: oa.id },
        data: { skipped: true, skipReason: "DEAD_SESSION" },
      });
      return;
    }

    await sleep(settings.joinDelayMs);
    let entity: unknown;
    try {
      entity = await joinGroup(client, groupLink);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await prisma.orderAccount.update({
        where: { id: oa.id },
        data: { skipped: true, skipReason: `JOIN_FAILED: ${msg.slice(0, 200)}` },
      });
      await logOrder(orderId, `Join failed (${account.phone || account.id}): ${msg}`, "error");
      return;
    }

    await prisma.orderAccount.update({ where: { id: oa.id }, data: { joinedAt: new Date() } });

    if (entity && typeof entity === "object" && "title" in entity) {
      const title = (entity as { title?: string }).title;
      const gid = (entity as { id?: unknown }).id;
      await prisma.order.update({
        where: { id: orderId },
        data: {
          ...(title ? { groupTitle: title } : {}),
          ...(gid != null ? { groupId: String(gid) } : {}),
        },
      });
    }

    let invitesByThisAccount = 0;

    while (!(await isCancelledOrPaused(orderId))) {
      const quota = await canAccountInvite(account.id);
      if (!quota.ok) {
        await logOrder(orderId, `Quota hit ${account.phone || account.id}: ${quota.reason}`, "warn");
        break;
      }

      const target = await claimNextTarget(orderId);
      if (!target) break;

      const user = await resolveTarget(client, target.value, target.kind);
      if (!user) {
        await recordInvite({
          orderId,
          targetId: target.id,
          accountId: account.id,
          status: "INVALID",
          errorCode: "RESOLVE_FAILED",
          errorMessage: "Could not resolve user",
        });
        await bumpInviteCounters(account.id, false);
        await sleep(randomBetween(settings.inviteDelayMinMs, settings.inviteDelayMaxMs));
        continue;
      }

      const result = await inviteUser(client, entity, user);

      if (result.status === "FLOOD" && result.errorCode === "FLOOD_WAIT") {
        await releaseClaim(target.id);
        await applyFloodWait(account.id, Number(result.errorMessage || 60));
        await logOrder(
          orderId,
          `FLOOD_WAIT on ${account.phone || account.id} — releasing account`,
          "warn",
        );
        break;
      }

      if (result.status === "FLOOD" && result.errorCode === "PEER_FLOOD") {
        await releaseClaim(target.id);
        await applyPeerFlood(account.id);
        await logOrder(orderId, `PEER_FLOOD on ${account.phone || account.id}`, "warn");
        break;
      }

      if (result.status === "SKIPPED" && result.errorCode === "NO_INVITE_RIGHTS") {
        await releaseClaim(target.id);
        await prisma.orderAccount.update({
          where: { id: oa.id },
          data: { skipped: true, skipReason: "NO_INVITE_RIGHTS" },
        });
        await logOrder(orderId, `No invite rights — skip account ${account.phone || account.id}`, "warn");
        break;
      }

      await recordInvite({
        orderId,
        targetId: target.id,
        accountId: account.id,
        status: result.status,
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
      });
      await bumpInviteCounters(
        account.id,
        result.status === "SUCCESS" || result.status === "ALREADY_MEMBER",
      );
      invitesByThisAccount++;
      await prisma.orderAccount.update({
        where: { id: oa.id },
        data: { inviteCount: { increment: 1 } },
      });
      await sleep(randomBetween(settings.inviteDelayMinMs, settings.inviteDelayMaxMs));
    }

    await sleep(settings.leaveDelayMs);
    await leaveGroup(client, entity);
    await prisma.orderAccount.update({ where: { id: oa.id }, data: { leftAt: new Date() } });
    await logOrder(
      orderId,
      `Account ${account.phone || account.username || account.id} done (${invitesByThisAccount})`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await logOrder(orderId, `Account error (${account.phone || account.id}): ${msg}`, "error");
    if (/AUTH_KEY|SESSION|USER_DEACTIVATED/i.test(msg)) {
      await prisma.account.update({
        where: { id: account.id },
        data: { status: "DEAD_SESSION", statusReason: msg.slice(0, 500) },
      });
    }
  } finally {
    clearInterval(renewTimer);
    if (client) {
      try {
        await client.disconnect();
      } catch {
        /* ignore */
      }
    }
    await releaseAccountLock(redis, account.id, lockToken);
    await releaseGlobalSlot(redis);
    await sleep(settings.accountSwitchDelayMs);
  }
}

/** Run account workers with bounded parallelism */
async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      if (!item) break;
      await fn(item);
    }
  });
  await Promise.all(runners);
}

export async function processOrder(orderId: string) {
  const settings = await getSettings();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { accounts: { include: { account: true } } },
  });

  if (!order) throw new Error(`Order ${orderId} not found`);
  if (order.status === "CANCELLED" || order.status === "COMPLETED") return;

  // Recover stuck CLAIMED from crashed workers
  await prisma.orderTarget.updateMany({
    where: { orderId, status: "CLAIMED" },
    data: { status: "PENDING" },
  });

  await prisma.order.update({
    where: { id: orderId },
    data: { status: "RUNNING", startedAt: order.startedAt ?? new Date(), errorMessage: null },
  });
  await logOrder(orderId, "Worker started (optimized parallel engine)");
  await publishProgress(orderId);

  const pendingCount = await prisma.orderTarget.count({
    where: { orderId, status: "PENDING" },
  });
  if (!pendingCount) {
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "COMPLETED", finishedAt: new Date() },
    });
    await logOrder(orderId, "No pending targets — completed");
    await publishProgress(orderId);
    return;
  }

  const accountSlots = order.accounts.filter((oa) => !oa.skipped) as OrderAccountRow[];
  const parallel = Math.min(
    5,
    settings.maxConcurrentAccountsGlobal,
    Math.max(1, accountSlots.length),
  );

  await mapPool(accountSlots, parallel, async (oa) => {
    if (await isCancelledOrPaused(orderId)) return;
    await runAccountWorker({ orderId, groupLink: order.groupLink, oa });
  });

  const remaining = await prisma.orderTarget.count({
    where: { orderId, status: "PENDING" },
  });
  const latest = await prisma.order.findUnique({ where: { id: orderId } });
  if (!latest) return;

  if (latest.status === "PAUSED" || latest.status === "CANCELLED") {
    await publishProgress(orderId);
    return;
  }

  if (remaining > 0) {
    const retries = latest.retryCount || 0;
    const maxRetries = 12; // ~1h of 5-min cooldowns
    if (retries >= maxRetries) {
      await prisma.order.update({
        where: { id: orderId },
        data: {
          status: "FAILED",
          finishedAt: new Date(),
          errorMessage: `${remaining} targets left after ${retries} retries`,
        },
      });
      await logOrder(orderId, `Gave up after ${retries} retries`, "error");
    } else {
      const added = await attachMoreAccounts(orderId, Math.min(10, remaining));
      const retryDelayMs = added > 0 ? 3000 : 5 * 60 * 1000;
      await logOrder(
        orderId,
        added > 0
          ? `Attached ${added} accounts — retry #${retries + 1}`
          : `${remaining} pending — cooldown retry #${retries + 1}`,
        "warn",
      );
      await prisma.order.update({
        where: { id: orderId },
        data: {
          status: "QUEUED",
          retryCount: { increment: 1 },
          errorMessage: `${remaining} targets pending`,
        },
      });
      await requeueOrder(orderId, retryDelayMs);
    }
  } else {
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "COMPLETED", finishedAt: new Date(), errorMessage: null },
    });
    await logOrder(orderId, "Order completed");
  }

  await publishProgress(orderId);
}
