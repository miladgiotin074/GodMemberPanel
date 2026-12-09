"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api } from "@/lib/api";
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
  Progress,
  SectionTitle,
  Skeleton,
  Stat,
  statusLabel,
} from "@/components/Shell";
import { useOrderStream } from "@/hooks/useOrderStream";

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
    errorMessage: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    accounts: Array<{
      id: string;
      skipped: boolean;
      skipReason: string | null;
      inviteCount: number;
      account: {
        id: string;
        phone: string | null;
        username: string | null;
        label: string | null;
        status: string;
      };
    }>;
    logs: Array<{ id: string; level: string; message: string; createdAt: string }>;
  };
  inviteStats: Record<string, number>;
};

type Target = { id: string; value: string; kind: string; status: string };

const targetFilters = [
  { id: "all", label: "همه" },
  { id: "PENDING", label: "در انتظار" },
  { id: "SUCCESS", label: "موفق" },
  { id: "FAILED", label: "ناموفق" },
  { id: "PRIVACY", label: "خصوصی" },
];

export default function OrderDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [data, setData] = useState<OrderDetail | null>(null);
  const [targets, setTargets] = useState<Target[]>([]);
  const [targetFilter, setTargetFilter] = useState("all");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [liveMsg, setLiveMsg] = useState<string | null>(null);
  const [askCancel, setAskCancel] = useState(false);
  const filterRef = useRef(targetFilter);
  filterRef.current = targetFilter;
  const targetsAt = useRef(0);

  const loadTargets = useCallback(
    async (status = filterRef.current) => {
      const query = status !== "all" ? `?status=${status}&take=40` : "?take=40";
      const res = await api<{ targets: Target[] }>(`/api/orders/${id}/targets${query}`);
      setTargets(res.targets);
    },
    [id],
  );

  const load = useCallback(async () => {
    try {
      const res = await api<OrderDetail>(`/api/orders/${id}`);
      setData(res);
      setError(null);
      await loadTargets().catch(() => undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    }
  }, [id, loadTargets]);

  useEffect(() => {
    void load();
  }, [load]);

  const skipFilterFetch = useRef(true);
  useEffect(() => {
    if (skipFilterFetch.current) {
      skipFilterFetch.current = false;
      return;
    }
    void loadTargets(targetFilter).catch(() => undefined);
  }, [targetFilter, loadTargets]);

  useOrderStream(
    id,
    (payload) => {
      setLiveMsg(payload.message || null);
      setData((prev) =>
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
      const now = Date.now();
      if (now - targetsAt.current > 3000) {
        targetsAt.current = now;
        void loadTargets().catch(() => undefined);
      }
    },
    () => void load(),
  );

  async function action(kind: "pause" | "resume" | "cancel") {
    setBusy(true);
    try {
      await api(`/api/orders/${id}/${kind}`, { method: "POST" });
      setAskCancel(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "action failed");
    } finally {
      setBusy(false);
    }
  }

  if (!data && !error) {
    return (
      <div className="space-y-3 pt-3">
        <Skeleton className="h-44 rounded-3xl" />
        <ListSkeleton rows={3} />
      </div>
    );
  }
  if (error && !data) {
    return (
      <div className="pt-3">
        <Notice tone="danger">{error}</Notice>
      </div>
    );
  }
  if (!data) return null;

  const order = data.order;
  const done = order.successCount + order.failedCount + order.skippedCount;
  const progress = order.totalTargets > 0 ? Math.round((done / order.totalTargets) * 100) : 0;
  const statLine = Object.entries(data.inviteStats)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${faNum(count)} ${statusLabel[status] || status}`)
    .join(" · ");

  return (
    <div className="space-y-4 pt-3">
      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-lg font-semibold">{order.title || "سفارش"}</div>
            {order.groupTitle && <div className="mt-1 text-sm">{order.groupTitle}</div>}
            <div className="mt-1 truncate text-[12px] text-[var(--muted)]" dir="ltr">
              {order.groupLink}
            </div>
          </div>
          <Badge tone={order.status}>{order.status}</Badge>
        </div>
        <div className="mt-4 flex items-end justify-between">
          <div className="text-[32px] font-semibold leading-none text-[var(--accent)]">{faNum(progress)}٪</div>
          <div className="text-[12px] text-[var(--muted)]">
            {faNum(done)} از {faNum(order.totalTargets)}
          </div>
        </div>
        <div className="mt-3">
          <Progress value={progress} />
        </div>
        {liveMsg && <div className="mt-2 text-[12px] leading-5 text-[var(--accent)]">{liveMsg}</div>}
        {statLine && <div className="mt-2 text-[11px] leading-5 text-[var(--muted)]">{statLine}</div>}
        <div className="mt-4 grid grid-cols-2 gap-2">
          <Stat label="موفق" value={order.successCount} tone="ok" />
          <Stat label="ناموفق" value={order.failedCount} tone="danger" />
          <Stat label="اسکیپ" value={order.skippedCount} tone="warn" />
          <Stat label="کل" value={order.totalTargets} />
        </div>
        {order.errorMessage && (
          <div className="mt-3">
            <Notice tone="warn">{order.errorMessage}</Notice>
          </div>
        )}
        {error && (
          <div className="mt-3">
            <Notice tone="danger">{error}</Notice>
          </div>
        )}
        <div className="mt-4 grid grid-cols-2 gap-2">
          {(order.status === "RUNNING" || order.status === "QUEUED") && (
            <Button variant="ghost" disabled={busy} onClick={() => void action("pause")}>
              توقف
            </Button>
          )}
          {order.status === "PAUSED" && (
            <Button disabled={busy} onClick={() => void action("resume")}>
              ادامه
            </Button>
          )}
          {!["COMPLETED", "CANCELLED"].includes(order.status) && (
            <Button variant="danger" disabled={busy} onClick={() => setAskCancel(true)}>
              لغو
            </Button>
          )}
        </div>
      </Card>

      <div>
        <SectionTitle>هدف‌ها</SectionTitle>
        <FilterChips value={targetFilter} onChange={setTargetFilter} options={targetFilters} />
        <div className="mt-2">
          {!targets.length && <Empty title="موردی نیست" hint="با این فیلتر هدفی پیدا نشد" />}
          {!!targets.length && (
            <Card>
              {targets.map((target, i) => (
                <div
                  key={target.id}
                  className={`flex items-center justify-between gap-3 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
                >
                  <div className="min-w-0 truncate text-sm" dir="ltr">
                    {target.value}
                  </div>
                  <Badge tone={target.status}>{target.status}</Badge>
                </div>
              ))}
            </Card>
          )}
        </div>
      </div>

      <div>
        <SectionTitle>اکانت‌ها</SectionTitle>
        {!order.accounts.length && <Empty title="اکانتی وصل نیست" />}
        {!!order.accounts.length && (
          <Card>
            {order.accounts.map((row, i) => (
              <div
                key={row.id}
                className={`flex items-center justify-between gap-3 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
              >
                <div className="min-w-0">
                  <div className="truncate text-sm">
                    {row.account.label || row.account.phone || row.account.username || row.account.id}
                  </div>
                  <div className="text-[12px] text-[var(--muted)]">
                    {faNum(row.inviteCount)} دعوت{row.skipped ? ` · ${row.skipReason}` : ""}
                  </div>
                </div>
                <Badge tone={row.skipped ? "DISABLED" : row.account.status}>
                  {row.skipped ? "SKIPPED" : row.account.status}
                </Badge>
              </div>
            ))}
          </Card>
        )}
      </div>

      <div>
        <SectionTitle>لاگ</SectionTitle>
        {!order.logs.length && <Empty title="هنوز لاگی نیست" />}
        {!!order.logs.length && (
          <Card className="max-h-80 overflow-y-auto">
            {order.logs.map((log, i) => (
              <div key={log.id} className={`px-4 py-2.5 text-[12px] ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <div className={log.level === "error" ? "text-[var(--danger)]" : log.level === "warn" ? "text-[var(--warn)]" : "text-[var(--muted)]"}>
                  {new Date(log.createdAt).toLocaleTimeString("fa-IR")}
                </div>
                <div className="mt-0.5 leading-5">{log.message}</div>
              </div>
            ))}
          </Card>
        )}
      </div>

      <Dialog
        open={askCancel}
        title="لغو سفارش؟"
        text="کارهای باقی‌مانده متوقف می‌شود و این سفارش دیگر ادامه پیدا نمی‌کند."
        confirmLabel={busy ? "در حال لغو…" : "لغو سفارش"}
        danger
        onClose={() => setAskCancel(false)}
        onConfirm={() => void action("cancel")}
      />
    </div>
  );
}
