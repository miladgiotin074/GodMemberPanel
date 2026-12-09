"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { api } from "@/lib/api";
import { Badge, Button, Card, Stat } from "@/components/Shell";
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

export default function OrderDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [data, setData] = useState<OrderDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [liveMsg, setLiveMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<OrderDetail>(`/api/orders/${id}`);
      setData(res);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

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
    },
    () => void load(),
  );

  async function action(kind: "pause" | "resume" | "cancel") {
    setBusy(true);
    try {
      await api(`/api/orders/${id}/${kind}`, { method: "POST" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "action failed");
    } finally {
      setBusy(false);
    }
  }

  if (error && !data) return <Card className="text-[var(--danger)]">{error}</Card>;
  if (!data) return <Card className="text-[var(--muted)]">در حال بارگذاری…</Card>;

  const o = data.order;
  const done = o.successCount + o.failedCount + o.skippedCount;
  const progress = o.totalTargets > 0 ? Math.round((done / o.totalTargets) * 100) : 0;

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">{o.title || "سفارش"}</h2>
              <Badge tone={o.status}>{o.status}</Badge>
            </div>
            <div className="mt-1 text-xs text-[var(--muted)] break-all">{o.groupLink}</div>
            {o.groupTitle && <div className="mt-1 text-sm">{o.groupTitle}</div>}
          </div>
          <div className="flex flex-wrap gap-2">
            {(o.status === "RUNNING" || o.status === "QUEUED") && (
              <Button variant="ghost" disabled={busy} onClick={() => void action("pause")}>
                توقف
              </Button>
            )}
            {o.status === "PAUSED" && (
              <Button disabled={busy} onClick={() => void action("resume")}>
                ادامه
              </Button>
            )}
            {!["COMPLETED", "CANCELLED"].includes(o.status) && (
              <Button variant="danger" disabled={busy} onClick={() => void action("cancel")}>
                لغو
              </Button>
            )}
          </div>
        </div>

        <div className="mt-4 h-2 overflow-hidden rounded-full bg-[var(--bg)]">
          <div
            className="h-full rounded-full bg-gradient-to-l from-[var(--accent)] to-[var(--accent-2)] transition-all duration-500"
            style={{ width: `${progress}%` }}
          />
        </div>
        <div className="mt-2 flex justify-between text-xs text-[var(--muted)]">
          <span>{progress}% پیشرفت</span>
          <span>
            {done}/{o.totalTargets}
          </span>
        </div>
        {liveMsg && <div className="mt-2 text-xs text-[var(--accent-2)]">{liveMsg}</div>}

        <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="کل" value={o.totalTargets} />
          <Stat label="موفق" value={o.successCount} tone="ok" />
          <Stat label="ناموفق" value={o.failedCount} tone="danger" />
          <Stat label="اسکیپ" value={o.skippedCount} tone="warn" />
        </div>

        {o.errorMessage && (
          <div className="mt-3 rounded-xl border border-[var(--warn)]/30 bg-[var(--warn)]/10 p-3 text-sm text-[var(--warn)]">
            {o.errorMessage}
          </div>
        )}
      </Card>

      <Card>
        <h3 className="mb-3 font-semibold">اکانت‌های تخصیص‌یافته</h3>
        <div className="space-y-2">
          {o.accounts.map((oa) => (
            <div
              key={oa.id}
              className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--bg-soft)] px-3 py-2 text-sm"
            >
              <div>
                <div>{oa.account.label || oa.account.phone || oa.account.username || oa.account.id}</div>
                <div className="text-xs text-[var(--muted)]">
                  دعوت‌ها: {oa.inviteCount}
                  {oa.skipped ? ` · Skip: ${oa.skipReason}` : ""}
                </div>
              </div>
              <Badge tone={oa.skipped ? "DISABLED" : oa.account.status}>
                {oa.skipped ? "SKIPPED" : oa.account.status}
              </Badge>
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <h3 className="mb-3 font-semibold">لاگ زنده</h3>
        <div className="max-h-80 space-y-2 overflow-y-auto">
          {o.logs.map((log) => (
            <div key={log.id} className="rounded-lg bg-[var(--bg)] px-3 py-2 text-xs">
              <span className="text-[var(--muted)]">
                {new Date(log.createdAt).toLocaleTimeString("fa-IR")} · {log.level}
              </span>
              <div className="mt-0.5">{log.message}</div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
