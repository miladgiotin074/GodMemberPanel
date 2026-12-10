/** Start / stop a target collection — shared by the panel routes and the bot. */
import { availabilityOf, prisma } from "@gmp/db";
import { groupKeyOf, isValidGroupLink } from "@gmp/shared";
import { collectQueue, publishControl } from "./queue";
import { HttpError } from "./errors";
import { getSettings } from "./settings";
import { lockedAccounts, poolSnapshot } from "./accounts";

export interface StartCollection {
  groupLink: string;
  activeDays: 3 | 7 | 30;
  maxMessages: number;
  maxUsers?: number | null;
  accountId?: string | null;
  note?: string;
  source: "panel" | "bot";
  createdById: string | null;
}

/** Accounts that could join a group right now (usable, not resting, under the join cap, not busy). */
export async function collectorAccountsAvailable() {
  const s = await getSettings();
  const now = new Date();
  const rows = (await poolSnapshot()).filter((r) => {
    const a = availabilityOf(r, s, now, { needsJoin: false });
    return (a.state === "ready" || a.state === "limit") && r.joins24h < s.maxJoinsPerAccount24h;
  });
  const busy = await lockedAccounts(rows.map((r) => r.id));
  return rows.filter((r) => !busy.has(r.id)).length;
}

export async function startCollection(input: StartCollection) {
  if (!isValidGroupLink(input.groupLink)) throw new HttpError(400, "INVALID_GROUP_LINK");
  if (input.accountId) {
    const acc = await prisma.account.findFirst({ where: { id: input.accountId, deletedAt: null }, select: { status: true } });
    if (!acc) throw new HttpError(404, "NOT_FOUND");
  }
  if (!(await collectorAccountsAvailable())) throw new HttpError(409, "NO_COLLECT_ACCOUNT");
  const col = await prisma.collection.create({
    data: {
      groupLink: input.groupLink.trim(),
      groupKey: groupKeyOf(input.groupLink),
      activeDays: input.activeDays,
      maxMessages: input.maxMessages,
      maxUsers: input.maxUsers ?? null,
      accountId: input.accountId ?? null,
      note: input.note || null,
      source: input.source,
      createdById: input.createdById,
    },
  });
  await collectQueue.add("collect", { collectionId: col.id }, { jobId: `collect-${col.id}-${Date.now()}`, removeOnComplete: true, removeOnFail: true, attempts: 1 });
  return col;
}

/** Stop: the worker stops after its current page and the account leaves the group. */
export async function stopCollection(id: string) {
  const res = await prisma.collection.updateMany({
    where: { id, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED", finishedAt: new Date(), note: "توسط ادمین متوقف شد" },
  });
  if (!res.count) {
    const c = await prisma.collection.findUnique({ where: { id }, select: { status: true } });
    if (!c) throw new HttpError(404, "NOT_FOUND");
    throw new HttpError(409, "COLLECTION_STATE", undefined, { status: c.status });
  }
  await publishControl(id, "cancel");
  // A job that has not started yet: drop it
  const jobs = await collectQueue.getJobs(["waiting", "delayed", "prioritized"], 0, 1000).catch(() => []);
  for (const j of jobs) if (j?.data?.collectionId === id) await j.remove().catch(() => undefined);
}
