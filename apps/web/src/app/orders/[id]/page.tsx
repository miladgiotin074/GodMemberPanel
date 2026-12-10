"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { TARGET_GROUPS } from "@gmp/shared/messages-fa";
import { api, ApiError, downloadOrderCsv } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import {
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  Field,
  FilterChips,
  Input,
  ListSkeleton,
  Notice,
  orderProgress,
  Progress,
  reasonText,
  SectionTitle,
  Segmented,
  Sheet,
  SheetAction,
  Skeleton,
  Stat,
  statusLabel,
  TextArea,
} from "@/components/Shell";
import { PriorityBadge, StaleChip, WaitChip } from "@/components/bits";
import { toast } from "@/components/Toast";
import { useOrderStream } from "@/hooks/useOrderStream";
import { dateTime, faNum, faText, fromLocalInput, parseNum, relativeTime, time, toLocalInput } from "@/lib/format";

type OrderAccountRow = {
  id: string;
  accountId: string;
  skipped: boolean;
  skipReason: string | null;
  inviteCount: number;
  addCount: number;
  lastError: string | null;
  restUntil: string | null;
  joinedAt: string | null;
  leftAt: string | null;
  busy: boolean;
  inGroup: boolean;
  account: { id: string; phone: string | null; username: string | null; label: string | null; status: string; deletedAt: string | null };
};

type Log = { id: string; level: string; message: string; createdAt: string };

type OrderDetail = {
  order: {
    id: string;
    title: string | null;
    status: string;
    priority: number;
    groupLink: string;
    groupTitle: string | null;
    totalTargets: number;
    successCount: number;
    memberCount: number;
    failedCount: number;
    skippedCount: number;
    retryCount: number;
    errorMessage: string | null;
    waitCode: string | null;
    waitUntil: string | null;
    scheduledAt: string | null;
    maxAccounts: number | null;
    parallelAccounts: number | null;
    invitesPerTurn: number | null;
    dailyAddCap: number | null;
    activeFrom: number | null;
    activeTo: number | null;
    ignoreMemory: boolean;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    donePerHour: number;
    addsPerHour: number;
    eta: string | null;
    locked: boolean;
    accounts: OrderAccountRow[];
    logs: Log[];
  };
  targetStats: Record<string, number>;
  skipStats: Record<string, number>;
};

type Target = {
  id: string;
  value: string;
  kind: string;
  status: string;
  attempts: number;
  lastCode: string | null;
  lastMessage: string | null;
  account: string | null;
  doneAt: string | null;
};

type TargetsPage = { targets: Target[]; total: number; nextCursor: string | null };

const PAGE = 50;
const LIVE = ["PENDING", "QUEUED", "RUNNING", "SCHEDULED"];
const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED"];

function accountName(a: OrderAccountRow["account"]) {
  return a.label || a.phone || (a.username ? `@${a.username}` : a.id.slice(0, 8));
}

export default function OrderDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const { data, error, reload, mutate, stale, updatedAt } = useApi<OrderDetail>(`/api/orders/${id}`);
  const [gone, setGone] = useState(false);
  const [liveMsg, setLiveMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "cancel" | "delete">(null);
  const [sheet, setSheet] = useState<null | "menu" | "edit" | "add" | "clone">(null);

  // ── targets (keyset paging + search)
  const [group, setGroup] = useState("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [targets, setTargets] = useState<Target[]>([]);
  const [targetTotal, setTargetTotal] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [targetsLoading, setTargetsLoading] = useState(true);
  const seq = useRef(0);
  const shown = useRef(PAGE);
  const targetsAt = useRef(0);
  const detailAt = useRef(Date.now());

  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), 350);
    return () => clearTimeout(t);
  }, [query]);

  const targetQuery = useCallback(
    (after: string | null, take = PAGE) => {
      const q = new URLSearchParams({ take: String(take) });
      if (group !== "all") q.set("group", group);
      if (search) q.set("search", search);
      if (after) q.set("cursor", after);
      return `/api/orders/${id}/targets?${q}`;
    },
    [id, group, search],
  );

  /** The first page again — as many rows as are shown (up to 500) */
  const refreshTargets = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const res = await api<TargetsPage>(targetQuery(null, Math.min(500, Math.max(PAGE, shown.current))));
      if (mine !== seq.current) return;
      setTargets(res.targets);
      shown.current = res.targets.length;
      setTargetTotal(res.total);
      setCursor(res.nextCursor);
    } catch {
      /* keep what is shown */
    } finally {
      if (mine === seq.current) setTargetsLoading(false);
    }
  }, [targetQuery]);

  useEffect(() => {
    shown.current = PAGE;
    setTargets([]);
    setTargetsLoading(true);
    void refreshTargets();
  }, [refreshTargets]);

  async function moreTargets() {
    if (!cursor) return;
    const mine = ++seq.current;
    try {
      const res = await api<TargetsPage>(targetQuery(cursor));
      if (mine !== seq.current) return;
      setTargets((prev) => {
        const next = [...prev, ...res.targets];
        shown.current = next.length;
        return next;
      });
      setTargetTotal(res.total);
      setCursor(res.nextCursor);
    } catch (e) {
      toast(e instanceof Error ? e.message : "بارگذاری نشد", "danger");
    }
  }

  // ── logs (paged, level filter)
  const [logLevel, setLogLevel] = useState<"all" | "warn" | "error">("all");
  const [olderLogs, setOlderLogs] = useState<Log[]>([]);
  const [logCursor, setLogCursor] = useState<string | null | undefined>(undefined);
  const { data: levelLogs } = useApi<{ logs: Log[]; nextCursor: string | null }>(logLevel === "all" ? null : `/api/orders/${id}/logs?level=${logLevel}`);
  useEffect(() => {
    setOlderLogs([]);
    setLogCursor(undefined);
  }, [logLevel]);
  const baseLogs = logLevel === "all" ? (data?.order.logs ?? []) : (levelLogs?.logs ?? []);
  const logs = [...baseLogs, ...olderLogs.filter((l) => !baseLogs.some((b) => b.id === l.id))];
  const nextLogCursor =
    logCursor !== undefined ? logCursor : logLevel === "all" ? (baseLogs.length >= 100 ? (baseLogs[baseLogs.length - 1]?.id ?? null) : null) : (levelLogs?.nextCursor ?? null);

  async function moreLogs() {
    if (!nextLogCursor) return;
    try {
      const res = await api<{ logs: Log[]; nextCursor: string | null }>(`/api/orders/${id}/logs?cursor=${nextLogCursor}${logLevel !== "all" ? `&level=${logLevel}` : ""}`);
      setOlderLogs((prev) => [...prev, ...res.logs]);
      setLogCursor(res.nextCursor);
    } catch (e) {
      toast(e instanceof Error ? e.message : "بارگذاری نشد", "danger");
    }
  }

  useOrderStream(id, gone ? "COMPLETED" : data?.order.status, {
    onEvent: (payload) => {
      if (payload.message) setLiveMsg(payload.message);
      const prevStatus = data?.order.status;
      mutate((prev) =>
        prev
          ? {
              ...prev,
              order: {
                ...prev.order,
                status: payload.status,
                successCount: payload.successCount,
                memberCount: payload.memberCount ?? prev.order.memberCount,
                failedCount: payload.failedCount,
                skippedCount: payload.skippedCount,
                totalTargets: payload.totalTargets,
                waitCode: payload.waitCode !== undefined ? payload.waitCode : prev.order.waitCode,
                waitUntil: payload.waitUntil !== undefined ? payload.waitUntil : prev.order.waitUntil,
              },
            }
          : prev,
      );
      if (prevStatus && prevStatus !== payload.status) {
        void reload();
        if (payload.status === "COMPLETED") toast("سفارش تمام شد ✅");
        if (payload.status === "FAILED") toast("سفارش متوقف شد — جزئیات را ببینید", "danger");
      }
      const now = Date.now();
      if (now - targetsAt.current > 5000) {
        targetsAt.current = now;
        void refreshTargets();
      }
      // accounts / logs / per-status counts change less often
      if (now - detailAt.current > 10_000) {
        detailAt.current = now;
        void reload();
      }
    },
    onRefresh: () => {
      void reload();
      void refreshTargets();
    },
    onGone: () => setGone(true),
  });

  async function action(kind: "pause" | "resume" | "cancel" | "retry" | "retry-all" | "delete" | "start-now") {
    setBusy(kind);
    try {
      if (kind === "delete") {
        await api(`/api/orders/${id}`, { method: "DELETE" });
        invalidate("/api/orders");
        invalidate("/api/dashboard");
        toast("سفارش حذف شد");
        router.replace("/orders");
        return;
      }
      if (kind === "retry" || kind === "retry-all") {
        const res = await api<{ pending: number }>(`/api/orders/${id}/retry`, { method: "POST", body: { includeFailed: kind === "retry-all" } });
        toast(`${faNum(res.pending)} هدف دوباره در صف قرار گرفت`);
      } else {
        await api(`/api/orders/${id}/${kind}`, { method: "POST" });
        toast(
          kind === "pause" ? "سفارش متوقف شد" : kind === "resume" ? "سفارش ادامه پیدا کرد" : kind === "start-now" ? "سفارش همین الان شروع می‌شود" : "سفارش لغو شد",
          kind === "cancel" ? "warn" : "ok",
        );
      }
      setConfirm(null);
      setSheet(null);
      invalidate("/api/orders");
      invalidate("/api/dashboard");
      await reload();
      await refreshTargets();
    } catch (e) {
      // The dialog stays open, so the admin can try again
      if (e instanceof ApiError && e.status === 404) setGone(true);
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
    } finally {
      setBusy(null);
    }
  }

  async function copyTargets(groupKey: string | null, label: string) {
    try {
      const q = new URLSearchParams({ format: "text" });
      if (groupKey) q.set("group", groupKey);
      const res = await api<{ text: string; count: number }>(`/api/orders/${id}/targets?${q}`, { timeoutMs: 60_000 });
      if (!res.count) {
        toast("موردی برای کپی نیست", "warn");
        return;
      }
      await navigator.clipboard.writeText(res.text);
      toast(`${faNum(res.count)} ${label} کپی شد`);
      setSheet(null);
    } catch {
      toast("کپی انجام نشد", "danger");
    }
  }

  async function exportCsv() {
    try {
      await downloadOrderCsv(id);
      setSheet(null);
    } catch (e) {
      toast(e instanceof Error ? e.message : "دانلود انجام نشد", "danger");
    }
  }

  const stats = data?.targetStats || {};
  const groupOptions = useMemo(
    () => [
      { id: "all", label: "همه" },
      ...TARGET_GROUPS.map((g) => ({ id: g.key as string, label: g.label as string, count: g.statuses.reduce((a, s) => a + (stats[s] || 0), 0) })),
    ],
    [stats],
  );

  if (gone || (error && !data && /پیدا نشد/.test(error))) {
    return (
      <div className="pt-6">
        <Empty title="این سفارش حذف شده است" hint="ممکن است ادمین دیگری آن را حذف کرده باشد." action={<Button onClick={() => router.replace("/orders")}>بازگشت به سفارش‌ها</Button>} />
      </div>
    );
  }
  if (!data && !error) {
    return (
      <div className="space-y-3 pt-3">
        <Skeleton className="h-56 rounded-3xl" />
        <ListSkeleton rows={3} />
      </div>
    );
  }
  if (error && !data) {
    return (
      <div className="pt-3">
        <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
          {error}
        </Notice>
      </div>
    );
  }
  if (!data) return null;

  const order = data.order;
  const p = orderProgress(order);
  const pendingCount = (stats.PENDING || 0) + (stats.CLAIMED || 0);
  const retriable = (stats.FAILED || 0) + (stats.FLOOD || 0);
  const live = LIVE.includes(order.status);
  const terminal = TERMINAL.includes(order.status);
  const activeAccounts = order.accounts.filter((a) => a.inGroup).length;
  const memorySkips = Object.entries(data.skipStats || {}).filter(([, n]) => n > 0);

  return (
    <div className="space-y-4 pt-3">
      <StaleChip stale={stale} updatedAt={updatedAt} onRetry={() => void reload()} />
      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-lg font-semibold leading-snug">{order.title || order.groupTitle || "سفارش"}</span>
              <PriorityBadge priority={order.priority} />
            </div>
            {order.title && order.groupTitle && <div className="mt-0.5 text-sm">{order.groupTitle}</div>}
            <div className="mt-1 truncate text-[12px] text-[var(--muted)]" dir="ltr">
              {order.groupLink}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Badge tone={order.status}>{order.status}</Badge>
            <button type="button" aria-label="گزینه‌های بیشتر" onClick={() => setSheet("menu")} className="press grid h-9 w-9 place-items-center rounded-full text-[var(--muted)] hover:bg-white/5">
              <DotsIcon />
            </button>
          </div>
        </div>

        <div className="mt-4 flex items-end justify-between">
          <div className="text-[34px] font-semibold leading-none tabular-nums text-[var(--accent)]">{faNum(p.pct)}٪</div>
          <div className="text-left text-[12px] leading-5 text-[var(--muted)]">
            <div className="tabular-nums">
              {faNum(p.done)} از {faNum(order.totalTargets)}
            </div>
            {live && order.donePerHour > 0 && <div>{faNum(order.donePerHour)} هدف در ساعت</div>}
            {live && order.eta && <div>پایان حدود {relativeTime(order.eta)}</div>}
          </div>
        </div>
        <div className="mt-3">
          <Progress segments={p.segments} />
        </div>
        {(order.waitCode || order.status === "SCHEDULED") && live && (
          <div className="mt-2">
            <WaitChip code={order.waitCode} until={order.waitUntil} scheduledAt={order.scheduledAt} status={order.status} />
          </div>
        )}
        {liveMsg && live && <div className="mt-2 line-clamp-2 text-[12px] leading-5 text-[var(--accent)]">{faText(liveMsg)}</div>}

        <div className="mt-4 grid grid-cols-4 gap-2">
          <Stat label="اضافه شد" value={order.successCount} tone="ok" />
          <Stat label="از قبل عضو" value={order.memberCount} tone="info" />
          <Stat label="ناموفق" value={order.failedCount} tone="danger" />
          <Stat label="در انتظار" value={pendingCount} />
        </div>
        {order.skippedCount > 0 && (
          <div className="mt-2 text-[11px] text-[var(--muted)]">
            {faNum(order.skippedCount)} مورد رد شد{memorySkips.length ? `: ${memorySkips.map(([code, n]) => `${reasonText(code)} ${faNum(n)}`).join(" · ")}` : ""}
          </div>
        )}

        <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--muted)]">
          <span>ساخته شده {relativeTime(order.createdAt)}</span>
          {order.startedAt && <span>شروع {dateTime(order.startedAt)}</span>}
          {order.finishedAt && <span>پایان {dateTime(order.finishedAt)}</span>}
          {live && <span>{faNum(activeAccounts)} اکانت در گروه</span>}
          {order.addsPerHour > 0 && <span>{faNum(order.addsPerHour)} ادد در ساعت گذشته</span>}
          {order.dailyAddCap && <span>سقف روزانه {faNum(order.dailyAddCap)}</span>}
          {order.invitesPerTurn && <span>{faNum(order.invitesPerTurn)} دعوت در هر نوبت</span>}
          {order.activeFrom != null && order.activeTo != null && (
            <span>
              ساعت کاری {faNum(order.activeFrom)} تا {faNum(order.activeTo)}
            </span>
          )}
        </div>

        {order.errorMessage && (
          <div className="mt-3">
            <Notice tone={order.status === "FAILED" ? "danger" : "warn"}>{faText(order.errorMessage)}</Notice>
          </div>
        )}
        {order.locked && !live && <div className="mt-3 text-[12px] text-[var(--warn)]">سفارش در حال توقف است؛ چند ثانیه صبر کنید.</div>}

        <div className="mt-4 grid grid-cols-2 gap-2">
          {order.status === "SCHEDULED" && (
            <Button loading={busy === "start-now"} disabled={!!busy} onClick={() => void action("start-now")}>
              شروع همین الان
            </Button>
          )}
          {live && (
            <Button variant="ghost" loading={busy === "pause"} disabled={!!busy} onClick={() => void action("pause")}>
              توقف موقت
            </Button>
          )}
          {order.status === "PAUSED" && (
            <Button loading={busy === "resume"} disabled={!!busy} onClick={() => void action("resume")}>
              ادامه
            </Button>
          )}
          {terminal && pendingCount > 0 && (
            <Button loading={busy === "retry"} disabled={!!busy || order.locked} onClick={() => void action("retry")}>
              ادامه {faNum(pendingCount)} باقی‌مانده
            </Button>
          )}
          {terminal && pendingCount === 0 && retriable > 0 && (
            <Button variant="soft" loading={busy === "retry-all"} disabled={!!busy || order.locked} onClick={() => void action("retry-all")}>
              تلاش مجدد خطاها
            </Button>
          )}
          {!terminal && (
            <Button variant="danger" disabled={!!busy} onClick={() => setConfirm("cancel")}>
              لغو سفارش
            </Button>
          )}
        </div>
      </Card>

      <div>
        <SectionTitle action={<span className="text-[11px] tabular-nums text-[var(--muted)]">{faNum(targetTotal)} مورد</span>}>هدف‌ها</SectionTitle>
        <div className="space-y-2">
          <FilterChips value={group} onChange={setGroup} options={groupOptions} />
          <Input type="search" aria-label="جستجوی هدف" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="جستجوی یوزرنیم یا شماره" dir="ltr" />
          {targetsLoading && !targets.length && <ListSkeleton rows={4} />}
          {!targetsLoading && !targets.length && <Empty title="موردی نیست" hint="با این فیلتر هدفی پیدا نشد." />}
          {!!targets.length && (
            <Card>
              {targets.map((t, i) => (
                <div key={t.id} className={`flex items-center justify-between gap-3 px-4 py-2.5 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                  <div className="min-w-0">
                    <div className="truncate text-sm" dir="ltr">
                      {t.kind === "USERNAME" ? `@${t.value}` : t.value}
                    </div>
                    {(t.lastCode || t.doneAt || t.account) && (
                      <div className="truncate text-[11px] text-[var(--muted)]">
                        {[t.lastCode && t.status !== "SUCCESS" ? reasonText(t.lastCode) : null, t.account, t.doneAt ? dateTime(t.doneAt) : null, t.attempts > 1 ? `${faNum(t.attempts)} تلاش` : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    )}
                  </div>
                  <Badge tone={t.status}>{t.status}</Badge>
                </div>
              ))}
            </Card>
          )}
          {cursor && (
            <Button variant="ghost" className="w-full" onClick={() => void moreTargets()}>
              نمایش بیشتر ({faNum(Math.max(0, targetTotal - targets.length))} مورد دیگر)
            </Button>
          )}
        </div>
      </div>

      <div>
        <SectionTitle>اکانت‌ها ({faNum(order.accounts.length)})</SectionTitle>
        {!order.accounts.length && <Empty title="اکانتی وصل نیست" hint="با شروع سفارش، اکانت‌های آزاد اضافه می‌شوند." />}
        {!!order.accounts.length && (
          <Card>
            {order.accounts.map((row, i) => {
              const resting = Boolean(row.restUntil && new Date(row.restUntil).getTime() > Date.now());
              const tone = row.skipped ? "DISABLED" : row.busy ? "RUNNING" : row.inGroup ? "PAUSED" : resting ? "COOLING" : row.account.status;
              const badge = row.skipped
                ? "کنار گذاشته"
                : row.busy
                  ? "در حال کار"
                  : row.inGroup
                    ? "در انتظار خروج"
                    : resting
                      ? "استراحت در این سفارش"
                      : row.leftAt
                        ? "خارج شد"
                        : statusLabel[row.account.status] || row.account.status;
              return (
                <div key={row.id} className={`flex items-center justify-between gap-3 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                  <div className="min-w-0">
                    <div className="truncate text-sm" dir="auto">
                      {accountName(row.account)}
                      {row.account.deletedAt ? " (حذف‌شده)" : ""}
                    </div>
                    <div className="truncate text-[12px] text-[var(--muted)]">
                      {faNum(row.addCount)} ادد از {faNum(row.inviteCount)} دعوت
                      {row.skipReason ? ` · ${reasonText(row.skipReason)}` : row.lastError ? ` · ${reasonText(row.lastError)}` : ""}
                      {resting ? ` · تا ${dateTime(row.restUntil)}` : ""}
                    </div>
                  </div>
                  <Badge tone={tone}>{badge}</Badge>
                </div>
              );
            })}
          </Card>
        )}
      </div>

      <div>
        <SectionTitle
          action={
            <div className="w-44">
              <Segmented
                value={logLevel}
                onChange={setLogLevel}
                options={[
                  { id: "all", label: "همه" },
                  { id: "warn", label: "هشدار" },
                  { id: "error", label: "خطا" },
                ]}
              />
            </div>
          }
        >
          رویدادها
        </SectionTitle>
        {!logs.length && <Empty title="رویدادی نیست" />}
        {!!logs.length && (
          <Card>
            {logs.map((log, i) => (
              <div key={log.id} className={`flex gap-3 px-4 py-2.5 text-[12px] ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${log.level === "error" ? "bg-[var(--danger)]" : log.level === "warn" ? "bg-[var(--warn)]" : "bg-white/25"}`} />
                <div className="min-w-0 flex-1">
                  <div className="leading-5">{faText(log.message)}</div>
                  <div className="mt-0.5 text-[11px] tabular-nums text-[var(--muted)]">{time(log.createdAt)}</div>
                </div>
              </div>
            ))}
            {nextLogCursor && (
              <button type="button" onClick={() => void moreLogs()} className="press w-full border-t border-[var(--line)] py-3 text-[12px] font-medium text-[var(--accent)]">
                رویدادهای قدیمی‌تر
              </button>
            )}
          </Card>
        )}
      </div>

      <Sheet open={sheet === "menu"} title="گزینه‌های سفارش" onClose={() => setSheet(null)}>
        <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
          {!terminal && (
            <SheetAction onClick={() => setSheet("edit")} hint="اولویت، زمان‌بندی، ساعت کاری، سقف‌ها">
              ویرایش تنظیمات سفارش
            </SheetAction>
          )}
          {!terminal && <SheetAction onClick={() => setSheet("add")}>افزودن هدف</SheetAction>}
          {terminal && pendingCount + retriable > 0 && (
            <SheetAction onClick={() => setSheet("clone")} hint="باقی‌مانده‌ها یا خطاها در یک سفارش تازه">
              سفارش جدید از باقی‌مانده / خطاها
            </SheetAction>
          )}
          <SheetAction onClick={() => void exportCsv()} hint="همه نتیجه‌ها در یک فایل CSV">
            دانلود نتایج (CSV)
          </SheetAction>
          <SheetAction onClick={() => void copyTargets(null, "هدف")}>کپی همه هدف‌ها</SheetAction>
          <SheetAction onClick={() => void copyTargets("pending", "هدف در انتظار")}>کپی هدف‌های باقی‌مانده</SheetAction>
          <SheetAction onClick={() => void copyTargets("error", "هدف خطادار")}>کپی هدف‌های خطادار</SheetAction>
          {terminal && retriable > 0 && pendingCount > 0 && (
            <SheetAction onClick={() => void action("retry-all")} disabled={!!busy} hint="خطاهای موقت هم دوباره امتحان می‌شوند">
              ادامه + تلاش مجدد خطاها
            </SheetAction>
          )}
          <SheetAction
            onClick={() => {
              void navigator.clipboard?.writeText(order.groupLink).then(() => toast("لینک گروه کپی شد"));
              setSheet(null);
            }}
          >
            کپی لینک گروه
          </SheetAction>
          {terminal && (
            <SheetAction
              danger
              onClick={() => {
                setSheet(null);
                setConfirm("delete");
              }}
            >
              حذف سفارش
            </SheetAction>
          )}
        </div>
      </Sheet>

      <EditSheet open={sheet === "edit"} order={order} onClose={() => setSheet(null)} onSaved={() => void reload()} />
      <AddTargetsSheet open={sheet === "add"} orderId={id} onClose={() => setSheet(null)} onSaved={() => void Promise.all([reload(), refreshTargets()])} />
      <CloneSheet
        open={sheet === "clone"}
        orderId={id}
        pending={pendingCount}
        failed={retriable}
        onClose={() => setSheet(null)}
        onCreated={(newId) => {
          invalidate("/api/orders");
          router.push(`/orders/${newId}`);
        }}
      />

      <Dialog
        open={confirm === "cancel"}
        title="لغو سفارش؟"
        text="کار اکانت‌ها متوقف می‌شود و این سفارش دیگر ادامه پیدا نمی‌کند. بعداً می‌توانید باقی‌مانده‌ها را دوباره اجرا کنید."
        confirmLabel="لغو سفارش"
        danger
        busy={busy === "cancel"}
        onClose={() => setConfirm(null)}
        onConfirm={() => void action("cancel")}
      />
      <Dialog
        open={confirm === "delete"}
        title="حذف سفارش؟"
        text="سفارش و همه هدف‌ها و گزارش‌هایش برای همیشه پاک می‌شود. این کار برگشت‌پذیر نیست."
        confirmLabel="حذف برای همیشه"
        danger
        busy={busy === "delete"}
        onClose={() => setConfirm(null)}
        onConfirm={() => void action("delete")}
      />
    </div>
  );
}

function HourOptions() {
  return (
    <>
      <option value="">—</option>
      {Array.from({ length: 24 }, (_, h) => (
        <option key={h} value={String(h)}>
          {faNum(h)}:۰۰
        </option>
      ))}
    </>
  );
}

const selectCls = "h-12 w-full rounded-2xl bg-[var(--surface-2)] px-3 text-[15px] text-[var(--text)] outline-none focus:ring-2 focus:ring-[var(--accent)]";

function EditSheet({ open, order, onClose, onSaved }: { open: boolean; order: OrderDetail["order"]; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ title: "", priority: "2", scheduleAt: "", parallel: "", perTurn: "", cap: "", max: "", from: "", to: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setErrors({});
    setForm({
      title: order.title ?? "",
      priority: String(order.priority ?? 2),
      scheduleAt: order.status === "SCHEDULED" ? toLocalInput(order.scheduledAt) : "",
      parallel: order.parallelAccounts ? String(order.parallelAccounts) : "",
      perTurn: order.invitesPerTurn ? String(order.invitesPerTurn) : "",
      cap: order.dailyAddCap ? String(order.dailyAddCap) : "",
      max: order.maxAccounts ? String(order.maxAccounts) : "",
      from: order.activeFrom != null ? String(order.activeFrom) : "",
      to: order.activeTo != null ? String(order.activeTo) : "",
    });
    // only when the sheet opens — background refreshes must not reset the form
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const canSchedule = ["SCHEDULED", "QUEUED", "PENDING", "PAUSED"].includes(order.status);
  const num = (v: string) => {
    const n = parseNum(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  };

  async function save() {
    if (Boolean(form.from) !== Boolean(form.to)) {
      setErrors({ activeFrom: "هر دو ساعت را وارد کنید یا هر دو را خالی بگذارید" });
      return;
    }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        title: form.title.trim(),
        priority: Number(form.priority),
        parallelAccounts: num(form.parallel),
        invitesPerTurn: num(form.perTurn),
        dailyAddCap: num(form.cap),
        activeFrom: form.from ? Number(form.from) : null,
        activeTo: form.to ? Number(form.to) : null,
      };
      const max = num(form.max);
      if (max) body.maxAccounts = max;
      if (canSchedule && (form.scheduleAt || order.status === "SCHEDULED")) body.scheduledAt = form.scheduleAt ? fromLocalInput(form.scheduleAt) : null;
      await api(`/api/orders/${order.id}`, { method: "PATCH", body });
      toast("تنظیمات سفارش ذخیره شد");
      invalidate("/api/orders");
      onSaved();
      onClose();
    } catch (e) {
      const err = e instanceof ApiError ? e : null;
      setErrors(err?.fields ?? {});
      toast(err?.message ?? "ذخیره نشد", "danger");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} title="ویرایش سفارش" subtitle="تغییرات از دور بعد اعمال می‌شود؛ اکانت در حال کار قطع نمی‌شود." onClose={onClose}>
      <div className="space-y-3 px-1">
        <Field label="عنوان" htmlFor="e-title">
          <Input id="e-title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} maxLength={200} />
        </Field>
        <Field label="اولویت">
          <Segmented
            value={form.priority}
            onChange={(v) => setForm({ ...form, priority: v })}
            options={[
              { id: "1", label: "بالا" },
              { id: "2", label: "معمولی" },
              { id: "3", label: "کم" },
            ]}
          />
        </Field>
        {canSchedule && (
          <Field label="زمان شروع" htmlFor="e-sched" hint="خالی = بدون زمان‌بندی" error={errors.scheduledAt}>
            <Input id="e-sched" type="datetime-local" value={form.scheduleAt} onChange={(e) => setForm({ ...form, scheduleAt: e.target.value })} dir="ltr" />
          </Field>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="از ساعت" htmlFor="e-from" error={errors.activeFrom}>
            <select id="e-from" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })} className={selectCls}>
              <HourOptions />
            </select>
          </Field>
          <Field label="تا ساعت" htmlFor="e-to">
            <select id="e-to" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} className={selectCls}>
              <HourOptions />
            </select>
          </Field>
        </div>
        <Field label="دعوت هر اکانت در هر نوبت" htmlFor="e-turn" hint="بعد از این تعداد دعوت اکانت از گروه خارج می‌شود؛ خالی = تنظیمات" error={errors.invitesPerTurn}>
          <Input id="e-turn" inputMode="numeric" value={form.perTurn} onChange={(e) => setForm({ ...form, perTurn: e.target.value })} placeholder="پیش‌فرض" dir="ltr" />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="اکانت هم‌زمان" htmlFor="e-par" error={errors.parallelAccounts}>
            <Input id="e-par" inputMode="numeric" value={form.parallel} onChange={(e) => setForm({ ...form, parallel: e.target.value })} placeholder="پیش‌فرض" dir="ltr" />
          </Field>
          <Field label="سقف ادد روزانه" htmlFor="e-cap" error={errors.dailyAddCap}>
            <Input id="e-cap" inputMode="numeric" value={form.cap} onChange={(e) => setForm({ ...form, cap: e.target.value })} placeholder="بدون سقف" dir="ltr" />
          </Field>
          <Field label="حداکثر اکانت" htmlFor="e-max" error={errors.maxAccounts}>
            <Input id="e-max" inputMode="numeric" value={form.max} onChange={(e) => setForm({ ...form, max: e.target.value })} placeholder="پیش‌فرض" dir="ltr" />
          </Field>
        </div>
        <Button className="w-full" loading={saving} onClick={() => void save()}>
          ذخیره
        </Button>
      </div>
    </Sheet>
  );
}

function AddTargetsSheet({ open, orderId, onClose, onSaved }: { open: boolean; orderId: string; onClose: () => void; onSaved: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [saving, setSaving] = useState(false);
  async function save() {
    const text = ref.current?.value ?? "";
    if (!text.trim()) return;
    setSaving(true);
    try {
      const res = await api<{ added: number; duplicates: number; skipped: number }>(`/api/orders/${orderId}/targets`, {
        method: "POST",
        body: { targetsText: text },
        timeoutMs: 120_000,
      });
      toast(`${faNum(res.added)} هدف اضافه شد${res.duplicates ? ` · ${faNum(res.duplicates)} تکراری` : ""}${res.skipped ? ` · ${faNum(res.skipped)} طبق حافظه رد شد` : ""}`);
      if (ref.current) ref.current.value = "";
      onSaved();
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : "اضافه نشد", "danger");
    } finally {
      setSaving(false);
    }
  }
  return (
    <Sheet open={open} title="افزودن هدف" subtitle="تکراری‌ها و موارد حافظه / لیست سیاه کنار گذاشته می‌شوند." onClose={onClose}>
      <div className="space-y-3 px-1">
        <TextArea ref={ref} rows={7} defaultValue="" placeholder={"@user1\n09121234567"} dir="ltr" autoCapitalize="none" spellCheck={false} aria-label="هدف‌های جدید" />
        <Button className="w-full" loading={saving} onClick={() => void save()}>
          افزودن
        </Button>
      </div>
    </Sheet>
  );
}

function CloneSheet({
  open,
  orderId,
  pending,
  failed,
  onClose,
  onCreated,
}: {
  open: boolean;
  orderId: string;
  pending: number;
  failed: number;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [saving, setSaving] = useState<string | null>(null);
  async function create(which: "remaining" | "failed" | "remaining_failed") {
    setSaving(which);
    try {
      const res = await api<{ order: { id: string; totalTargets: number } }>(`/api/orders/${orderId}/clone`, { method: "POST", body: { which } });
      toast(`سفارش جدید با ${faNum(res.order.totalTargets)} هدف ساخته شد`);
      onClose();
      onCreated(res.order.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : "ساخته نشد", "danger");
    } finally {
      setSaving(null);
    }
  }
  return (
    <Sheet open={open} title="سفارش جدید از این سفارش" subtitle="همان گروه و تنظیمات؛ فقط هدف‌های انتخابی." onClose={onClose}>
      <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
        <SheetAction onClick={() => void create("remaining")} disabled={!pending || !!saving} hint={`${faNum(pending)} هدف`}>
          فقط باقی‌مانده‌ها
        </SheetAction>
        <SheetAction onClick={() => void create("failed")} disabled={!failed || !!saving} hint={`${faNum(failed)} هدف`}>
          فقط خطاها
        </SheetAction>
        <SheetAction onClick={() => void create("remaining_failed")} disabled={!(pending + failed) || !!saving} hint={`${faNum(pending + failed)} هدف`}>
          باقی‌مانده‌ها + خطاها
        </SheetAction>
      </div>
    </Sheet>
  );
}

function DotsIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="5" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="12" cy="19" r="1.8" />
    </svg>
  );
}
