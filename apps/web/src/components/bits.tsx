"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { Badge, orderProgress, Progress, waitText } from "./Shell";
import { dateTime, faNum, hourLabel, relativeTime } from "@/lib/format";

/** "offline — last updated 2 min ago" when the shown data may be old */
export function StaleChip({ stale, updatedAt, onRetry }: { stale: boolean; updatedAt: number | null; onRetry?: () => void }) {
  if (!stale) return null;
  return (
    <button
      type="button"
      onClick={onRetry}
      className="press inline-flex items-center gap-1.5 rounded-full bg-[rgba(255,196,0,0.12)] px-3 py-1 text-[11px] text-[var(--warn)]"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      ارتباط قطع است{updatedAt ? ` — آخرین به‌روزرسانی ${relativeTime(new Date(updatedAt))}` : ""}
    </button>
  );
}

/** Re-render every `ms` (countdowns, relative times) */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Why a live order waits, and until when ("…تا ۱۴:۳۰ (۱۲ دقیقه دیگر)") */
export function WaitChip({ code, until, scheduledAt, status }: { code?: string | null; until?: string | null; scheduledAt?: string | null; status?: string }) {
  const now = useNow(30_000);
  const at = status === "SCHEDULED" ? scheduledAt : until;
  const text = status === "SCHEDULED" ? "زمان‌بندی‌شده" : waitText(code);
  if (!text) return null;
  const future = at && new Date(at).getTime() > now;
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-[var(--surface-3)] px-2.5 py-1 text-[11px] text-[var(--muted)]">
      <ClockIcon />
      <span className="truncate">
        {text}
        {future ? ` — ${dateTime(at)} (${relativeTime(at, now)})` : ""}
      </span>
    </span>
  );
}

export function PriorityBadge({ priority }: { priority?: number }) {
  if (!priority || priority === 2) return null;
  return priority === 1 ? (
    <span className="rounded-full bg-rose-400/15 px-2 py-0.5 text-[10px] font-medium text-rose-300">اولویت بالا</span>
  ) : (
    <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium text-[var(--muted)]">اولویت کم</span>
  );
}

export type OrderSummary = {
  id: string;
  title: string | null;
  groupTitle: string | null;
  groupLink: string;
  status: string;
  priority?: number;
  totalTargets: number;
  successCount: number;
  memberCount?: number;
  failedCount: number;
  skippedCount: number;
  waitCode?: string | null;
  waitUntil?: string | null;
  scheduledAt?: string | null;
  createdAt: string;
  donePerHour?: number;
  addsPerHour?: number;
  eta?: string | null;
  errorMessage?: string | null;
};

const LIVE = ["PENDING", "QUEUED", "RUNNING", "SCHEDULED"];

export function OrderRow({ order, first, leading }: { order: OrderSummary; first?: boolean; leading?: ReactNode }) {
  const p = orderProgress(order);
  const live = LIVE.includes(order.status);
  return (
    <div className={`flex items-stretch ${first ? "" : "border-t border-[var(--line)]"}`}>
      {leading}
      <Link href={`/orders/${order.id}`} className="press block min-w-0 flex-1 px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium">{order.title || order.groupTitle || order.groupLink}</span>
              <PriorityBadge priority={order.priority} />
            </div>
            <div className="mt-0.5 truncate text-[12px] text-[var(--muted)]">
              {faNum(order.successCount)} اضافه شد
              {order.memberCount ? ` · ${faNum(order.memberCount)} از قبل عضو` : ""} از {faNum(order.totalTargets)} · {relativeTime(order.createdAt)}
            </div>
          </div>
          <Badge tone={order.status}>{order.status}</Badge>
        </div>
        <div className="mt-2.5">
          <Progress segments={p.segments} />
        </div>
        {live && (order.waitCode || order.status === "SCHEDULED" || order.donePerHour) ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {(order.waitCode || order.status === "SCHEDULED") && (
              <WaitChip code={order.waitCode} until={order.waitUntil} scheduledAt={order.scheduledAt} status={order.status} />
            )}
            {!!order.donePerHour && (
              <span className="text-[11px] text-[var(--muted)]">
                {faNum(order.donePerHour)} هدف در ساعت{order.eta ? ` · پایان حدود ${relativeTime(order.eta)}` : ""}
              </span>
            )}
          </div>
        ) : null}
      </Link>
    </div>
  );
}

/** 24 hourly bars of real adds (invites behind, lighter) */
export function HourBars({ data }: { data: Array<{ hour: string; adds: number; invites: number }> }) {
  const max = Math.max(1, ...data.map((d) => d.invites), ...data.map((d) => d.adds));
  const total = data.reduce((a, b) => a + b.adds, 0);
  return (
    <div>
      <div className="flex h-24 items-end gap-[3px]" role="img" aria-label={`ادد در ۲۴ ساعت گذشته: ${faNum(total)}`}>
        {data.map((d) => (
          <div key={d.hour} className="relative flex h-full flex-1 items-end" title={`${hourLabel(d.hour)} — ${faNum(d.adds)} ادد از ${faNum(d.invites)} دعوت`}>
            <div className="absolute inset-x-0 bottom-0 rounded-t-sm bg-white/10" style={{ height: `${(d.invites / max) * 100}%` }} />
            <div className="relative w-full rounded-t-sm bg-[var(--accent)]" style={{ height: `${(d.adds / max) * 100}%`, minHeight: d.adds ? 2 : 0 }} />
          </div>
        ))}
      </div>
      {data.length > 0 && (
        <div className="mt-1.5 flex justify-between text-[10px] text-[var(--muted)]">
          <span>{hourLabel(data[0].hour)}</span>
          <span>{hourLabel(data[Math.floor(data.length / 2)].hour)}</span>
          <span>اکنون</span>
        </div>
      )}
    </div>
  );
}

export function HealthChip({ ok, label, title }: { ok: boolean | null; label: string; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] ${
        ok == null ? "bg-white/10 text-[var(--muted)]" : ok ? "bg-emerald-400/10 text-emerald-300" : "bg-rose-400/15 text-rose-300"
      }`}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}

function ClockIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}
