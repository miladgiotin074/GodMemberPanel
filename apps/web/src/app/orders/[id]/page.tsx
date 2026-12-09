"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import {
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  faNum,
  FilterChips,
  ListSkeleton,
  Notice,
  orderProgress,
  Progress,
  reasonText,
  SectionTitle,
  Sheet,
  SheetAction,
  Skeleton,
  Stat,
  statusLabel,
} from "@/components/Shell";
import { toast } from "@/components/Toast";
import { useOrderStream } from "@/hooks/useOrderStream";
import { dateTime, duration, relativeTime, time } from "@/lib/format";

type OrderDetail = {
  order: {
    id: string;
    title: string | null;
    status: string;
    groupLink: string;
    groupTitle: string | null;
    totalTargets: number;
    successCount: number;
    failedCount: number;
    skippedCount: number;
    retryCount: number;
    errorMessage: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    accounts: Array<{
      id: string;
      skipped: boolean;
      skipReason: string | null;
      inviteCount: number;
      joinedAt: string | null;
      leftAt: string | null;
      account: { id: string; phone: string | null; username: string | null; label: string | null; status: string };
    }>;
    logs: Array<{ id: string; level: string; message: string; createdAt: string }>;
  };
  targetStats: Record<string, number>;
};

type Target = {
  id: string;
  value: string;
  kind: string;
  status: string;
  errorCode: string | null;
  at: string | null;
};

const PAGE = 50;
const LIVE = ["PENDING", "QUEUED", "RUNNING"];
const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED"];

const targetFilterDefs: Array<{ id: string; label: string; statuses: string[] }> = [
  { id: "all", label: "همه", statuses: [] },
  { id: "pending", label: "در انتظار", statuses: ["PENDING", "CLAIMED"] },
  { id: "ok", label: "موفق", statuses: ["SUCCESS", "ALREADY_MEMBER"] },
  { id: "privacy", label: "حریم خصوصی", statuses: ["PRIVACY"] },
  { id: "invalid", label: "نامعتبر", statuses: ["INVALID"] },
  { id: "failed", label: "خطا", statuses: ["FAILED", "FLOOD", "SKIPPED"] },
];

export default function OrderDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const { data, error, reload, mutate } = useApi<OrderDetail>(`/api/orders/${id}`);
  const [targets, setTargets] = useState<Target[]>([]);
  const [targetTotal, setTargetTotal] = useState(0);
  const [targetsLoading, setTargetsLoading] = useState(true);
  const [targetFilter, setTargetFilter] = useState("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [liveMsg, setLiveMsg] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "cancel" | "delete">(null);
  const [menu, setMenu] = useState(false);
  const [showAllLogs, setShowAllLogs] = useState(false);
  const filterRef = useRef(targetFilter);
  filterRef.current = targetFilter;
  const targetsAt = useRef(0);
  const detailAt = useRef(Date.now());
  const shownRef = useRef(PAGE);

  const statusesFor = (f: string) => targetFilterDefs.find((d) => d.id === f)?.statuses || [];

  const loadTargets = useCallback(
    async (opts: { append?: boolean } = {}) => {
      const f = filterRef.current;
      const statuses = statusesFor(f);
      const skip = opts.append ? targets.length : 0;
      const take = opts.append ? PAGE : Math.max(PAGE, shownRef.current);
      const q = new URLSearchParams({ take: String(take), skip: String(skip) });
      if (statuses.length) q.set("status", statuses.join(","));
      const res = await api<{ targets: Target[]; total: number }>(`/api/orders/${id}/targets?${q}`);
      if (filterRef.current !== f) return; // filter changed meanwhile
      setTargets((prev) => {
        const next = opts.append ? [...prev, ...res.targets] : res.targets;
        shownRef.current = next.length;
        return next;
      });
      setTargetTotal(res.total);
      setTargetsLoading(false);
    },
    [id, targets.length],
  );

  useEffect(() => {
    shownRef.current = PAGE;
    setTargetsLoading(true);
    void loadTargets().catch(() => setTargetsLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetFilter, id]);

  useOrderStream(
    id,
    data?.order.status,
    (payload) => {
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
                failedCount: payload.failedCount,
                skippedCount: payload.skippedCount,
                totalTargets: payload.totalTargets,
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
      if (now - targetsAt.current > 4000) {
        targetsAt.current = now;
        void loadTargets().catch(() => undefined);
      }
      // accounts / logs / per-status counts change less often
      if (now - detailAt.current > 10_000) {
        detailAt.current = now;
        void reload();
      }
    },
    () => {
      void reload();
      void loadTargets().catch(() => undefined);
    },
  );

  async function action(kind: "pause" | "resume" | "cancel" | "retry" | "retry-all" | "delete") {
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
        const res = await api<{ pending: number; accountsAdded: number }>(`/api/orders/${id}/retry`, {
          method: "POST",
          body: { includeFailed: kind === "retry-all" },
        });
        toast(`${faNum(res.pending)} هدف دوباره در صف قرار گرفت`);
      } else {
        await api(`/api/orders/${id}/${kind}`, { method: "POST" });
        toast(kind === "pause" ? "سفارش متوقف شد" : kind === "resume" ? "سفارش ادامه پیدا کرد" : "سفارش لغو شد", kind === "cancel" ? "warn" : "ok");
      }
      setConfirm(null);
      setMenu(false);
      invalidate("/api/orders");
      invalidate("/api/dashboard");
      await reload();
      await loadTargets().catch(() => undefined);
    } catch (e) {
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
    } finally {
      setBusy(null);
    }
  }

  async function copyTargets(statuses: string[], label: string) {
    try {
      const q = new URLSearchParams({ format: "text" });
      if (statuses.length) q.set("status", statuses.join(","));
      const res = await api<{ text: string; count: number }>(`/api/orders/${id}/targets?${q}`);
      if (!res.count) {
        toast("موردی برای کپی نیست", "warn");
        return;
      }
      await navigator.clipboard.writeText(res.text);
      toast(`${faNum(res.count)} ${label} کپی شد`);
      setMenu(false);
    } catch {
      toast("کپی انجام نشد", "danger");
    }
  }

  const stats = data?.targetStats || {};
  const filterOptions = useMemo(
    () =>
      targetFilterDefs.map((d) => ({
        id: d.id,
        label: d.label,
        count: d.statuses.length ? d.statuses.reduce((a, s) => a + (stats[s] || 0), 0) : undefined,
      })),
    [stats],
  );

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
  const retriable = (stats.FAILED || 0) + (stats.FLOOD || 0) + (stats.SKIPPED || 0);
  const live = LIVE.includes(order.status);
  const terminal = TERMINAL.includes(order.status);

  // ETA from the average pace since start
  let eta: string | null = null;
  if (order.status === "RUNNING" && order.startedAt && p.done > 3 && pendingCount > 0) {
    const elapsed = Date.now() - new Date(order.startedAt).getTime();
    eta = duration((elapsed / p.done) * pendingCount);
  }
  const activeAccounts = order.accounts.filter((a) => a.joinedAt && !a.leftAt).length;
  const logs = showAllLogs ? order.logs : order.logs.slice(0, 12);

  return (
    <div className="space-y-4 pt-3">
      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-lg font-semibold leading-snug">{order.title || order.groupTitle || "سفارش"}</div>
            {order.title && order.groupTitle && <div className="mt-0.5 text-sm">{order.groupTitle}</div>}
            <div className="mt-1 truncate text-[12px] text-[var(--muted)]" dir="ltr">
              {order.groupLink}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Badge tone={order.status}>{order.status}</Badge>
            <button
              type="button"
              aria-label="گزینه‌های بیشتر"
              onClick={() => setMenu(true)}
              className="press grid h-9 w-9 place-items-center rounded-full text-[var(--muted)] hover:bg-white/5"
            >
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
            {eta && <div>حدود {eta} مانده</div>}
          </div>
        </div>
        <div className="mt-3">
          <Progress segments={p.segments} />
        </div>
        {liveMsg && live && <div className="mt-2 line-clamp-2 text-[12px] leading-5 text-[var(--accent)]">{liveMsg}</div>}

        <div className="mt-4 grid grid-cols-3 gap-2">
          <Stat label="موفق" value={order.successCount} tone="ok" />
          <Stat label="ناموفق" value={order.failedCount} tone="danger" />
          <Stat label="در انتظار" value={pendingCount} tone={pendingCount ? "info" : "default"} />
        </div>

        <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--muted)]">
          <span>ساخته شده {relativeTime(order.createdAt)}</span>
          {order.startedAt && <span>شروع {dateTime(order.startedAt)}</span>}
          {order.finishedAt && <span>پایان {dateTime(order.finishedAt)}</span>}
          {live && <span>{faNum(activeAccounts)} اکانت در حال کار</span>}
        </div>

        {order.errorMessage && (
          <div className="mt-3">
            <Notice tone={order.status === "FAILED" ? "danger" : "warn"}>{order.errorMessage}</Notice>
          </div>
        )}

        <div className="mt-4 grid grid-cols-2 gap-2">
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
            <Button loading={busy === "retry"} disabled={!!busy} onClick={() => void action("retry")}>
              ادامه {faNum(pendingCount)} باقی‌مانده
            </Button>
          )}
          {terminal && pendingCount === 0 && retriable > 0 && (
            <Button variant="soft" loading={busy === "retry-all"} disabled={!!busy} onClick={() => void action("retry-all")}>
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
        <FilterChips value={targetFilter} onChange={setTargetFilter} options={filterOptions} />
        <div className="mt-2 space-y-2">
          {targetsLoading && !targets.length && <ListSkeleton rows={4} />}
          {!targetsLoading && !targets.length && <Empty title="موردی نیست" hint="با این فیلتر هدفی پیدا نشد." />}
          {!!targets.length && (
            <Card>
              {targets.map((target, i) => (
                <div
                  key={target.id}
                  className={`flex items-center justify-between gap-3 px-4 py-2.5 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm" dir="ltr">
                      {target.kind === "USERNAME" ? `@${target.value}` : target.value}
                    </div>
                    {target.errorCode && target.status !== "SUCCESS" && (
                      <div className="truncate text-[11px] text-[var(--muted)]">{reasonText(target.errorCode)}</div>
                    )}
                  </div>
                  <Badge tone={target.status}>{target.status}</Badge>
                </div>
              ))}
            </Card>
          )}
          {targets.length < targetTotal && (
            <Button variant="ghost" className="w-full" onClick={() => void loadTargets({ append: true })}>
              نمایش بیشتر ({faNum(targetTotal - targets.length)} مورد دیگر)
            </Button>
          )}
        </div>
      </div>

      <div>
        <SectionTitle>اکانت‌ها ({faNum(order.accounts.length)})</SectionTitle>
        {!order.accounts.length && <Empty title="اکانتی وصل نیست" />}
        {!!order.accounts.length && (
          <Card>
            {order.accounts.map((row, i) => {
              const inGroup = Boolean(row.joinedAt && !row.leftAt);
              const working = inGroup && live;
              const tone = row.skipped ? "DISABLED" : working ? "RUNNING" : inGroup ? "PAUSED" : row.account.status;
              const badge = row.skipped
                ? "کنار گذاشته"
                : working
                  ? "در گروه"
                  : inGroup
                    ? "در انتظار خروج"
                    : row.leftAt
                      ? "خارج شد"
                      : statusLabel[row.account.status] || row.account.status;
              return (
                <div
                  key={row.id}
                  className={`flex items-center justify-between gap-3 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm" dir="auto">
                      {row.account.label || row.account.phone || (row.account.username ? `@${row.account.username}` : row.account.id.slice(0, 8))}
                    </div>
                    <div className="truncate text-[12px] text-[var(--muted)]">
                      {faNum(row.inviteCount)} دعوت{row.skipReason ? ` · ${reasonText(row.skipReason)}` : ""}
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
        <SectionTitle>رویدادها</SectionTitle>
        {!order.logs.length && <Empty title="هنوز رویدادی نیست" />}
        {!!order.logs.length && (
          <Card>
            {logs.map((log, i) => (
              <div key={log.id} className={`flex gap-3 px-4 py-2.5 text-[12px] ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <span
                  className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                    log.level === "error" ? "bg-[var(--danger)]" : log.level === "warn" ? "bg-[var(--warn)]" : "bg-white/25"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="leading-5">{log.message}</div>
                  <div className="mt-0.5 text-[11px] tabular-nums text-[var(--muted)]">{time(log.createdAt)}</div>
                </div>
              </div>
            ))}
            {order.logs.length > logs.length && (
              <button
                type="button"
                onClick={() => setShowAllLogs(true)}
                className="press w-full border-t border-[var(--line)] py-3 text-[12px] font-medium text-[var(--accent)]"
              >
                نمایش همه ({faNum(order.logs.length)})
              </button>
            )}
          </Card>
        )}
      </div>

      <Sheet open={menu} title="گزینه‌های سفارش" onClose={() => setMenu(false)}>
        <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
          <SheetAction onClick={() => void copyTargets([], "هدف")}>کپی همه هدف‌ها</SheetAction>
          <SheetAction onClick={() => void copyTargets(["PENDING", "CLAIMED"], "هدف در انتظار")} hint="برای ساخت سفارش جدید با باقی‌مانده‌ها">
            کپی هدف‌های باقی‌مانده
          </SheetAction>
          <SheetAction onClick={() => void copyTargets(["FAILED", "FLOOD", "SKIPPED", "PRIVACY", "INVALID"], "هدف ناموفق")}>
            کپی هدف‌های ناموفق
          </SheetAction>
          {terminal && retriable > 0 && pendingCount > 0 && (
            <SheetAction onClick={() => void action("retry-all")} disabled={!!busy} hint="خطاهای موقت هم دوباره امتحان می‌شوند">
              ادامه + تلاش مجدد خطاها
            </SheetAction>
          )}
          <SheetAction
            onClick={() => {
              void navigator.clipboard?.writeText(order.groupLink).then(() => toast("لینک گروه کپی شد"));
              setMenu(false);
            }}
          >
            کپی لینک گروه
          </SheetAction>
          {terminal && (
            <SheetAction
              danger
              onClick={() => {
                setMenu(false);
                setConfirm("delete");
              }}
            >
              حذف سفارش
            </SheetAction>
          )}
        </div>
      </Sheet>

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

function DotsIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="5" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="12" cy="19" r="1.8" />
    </svg>
  );
}
