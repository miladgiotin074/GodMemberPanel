"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { COLLECTION_STATUS_FA, LAST_SEEN_FA } from "@gmp/shared/messages-fa";
import { api } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import { Badge, Button, Card, Dialog, Empty, ListSkeleton, Notice, Progress, SectionTitle, Skeleton, Stat } from "@/components/Shell";
import { toast } from "@/components/Toast";
import { dateTime, faNum, faText, relativeTime } from "@/lib/format";

type Detail = {
  collection: {
    id: string;
    groupLink: string;
    groupTitle: string | null;
    status: string;
    activeDays: number;
    maxMessages: number;
    maxUsers: number | null;
    scannedMessages: number;
    seenUsers: number;
    collected: number;
    duplicates: number;
    skippedAdmins: number;
    skippedBots: number;
    skippedNoUsername: number;
    skippedInactive: number;
    errorMessage: string | null;
    note: string | null;
    joinedByUs: boolean;
    leftAt: string | null;
    source: string;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    unused: number;
    account: { id: string; phone: string | null; username: string | null; label: string | null } | null;
  };
  recent: Array<{ username: string; lastSeen: string; lastSeenAt: string | null; usedAt: string | null; usedOrderId: string | null }>;
  orders: Array<{ orderId: string; count: number }>;
};

const LIVE = ["QUEUED", "RUNNING"];
const DAYS_FA: Record<number, string> = { 3: "۳ روز اخیر", 7: "هفته اخیر", 30: "ماه اخیر" };

export default function CollectionPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { data, error, reload } = useApi<Detail>(`/api/collections/${id}`, {
    refreshMs: (d) => (d && LIVE.includes(d.collection.status) ? 3_000 : d && d.collection.joinedByUs && !d.collection.leftAt ? 10_000 : 0),
  });
  const [confirm, setConfirm] = useState<null | "stop" | "delete">(null);
  const [busy, setBusy] = useState(false);

  async function run(kind: "stop" | "delete") {
    setBusy(true);
    try {
      if (kind === "stop") {
        await api(`/api/collections/${id}/stop`, { method: "POST" });
        toast("متوقف شد؛ اکانت از گروه خارج می‌شود");
      } else {
        await api(`/api/collections/${id}`, { method: "DELETE" });
        toast("حذف شد (کاربران جمع‌آوری‌شده باقی می‌مانند)");
        invalidate("/api/collections");
        router.replace("/collect");
        return;
      }
      setConfirm(null);
      invalidate("/api/collections");
      await reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
    } finally {
      setBusy(false);
    }
  }

  if (!data && !error) {
    return (
      <div className="space-y-3 pt-3">
        <Skeleton className="h-48 rounded-3xl" />
        <ListSkeleton rows={3} />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="pt-3">
        <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
          {error}
        </Notice>
      </div>
    );
  }

  const c = data.collection;
  const live = LIVE.includes(c.status);
  const pct = c.maxMessages ? Math.min(100, (c.scannedMessages / c.maxMessages) * 100) : 0;
  const account = c.account ? c.account.label || c.account.phone || (c.account.username ? `@${c.account.username}` : c.account.id.slice(0, 8)) : null;

  return (
    <div className="space-y-4 pt-3">
      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-lg font-semibold">{c.groupTitle || "جمع‌آوری"}</div>
            <div className="mt-1 truncate text-[12px] text-[var(--muted)]" dir="ltr">
              {c.groupLink}
            </div>
          </div>
          <Badge tone={c.status}>{COLLECTION_STATUS_FA[c.status] ?? c.status}</Badge>
        </div>
        <div className="mt-4">
          <Progress value={c.status === "COMPLETED" ? 100 : pct} />
          <div className="mt-1.5 text-[11px] text-[var(--muted)]">
            {faNum(c.scannedMessages)} از حداکثر {faNum(c.maxMessages)} پیام خوانده شد · {DAYS_FA[c.activeDays] ?? `${faNum(c.activeDays)} روز`}
            {c.maxUsers ? ` · سقف ${faNum(c.maxUsers)} کاربر` : ""}
          </div>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2">
          <Stat label="کاربر جدید" value={c.collected} tone="ok" />
          <Stat label="آماده سفارش" value={c.unused} tone="info" />
          <Stat label="تکراری" value={c.duplicates} />
        </div>
        <div className="mt-3 text-[11px] leading-6 text-[var(--muted)]">
          {faNum(c.seenUsers)} کاربر دیده شد · رد شده: ادمین یا اکانت خودی {faNum(c.skippedAdmins)} · ربات {faNum(c.skippedBots)} · بدون یوزرنیم {faNum(c.skippedNoUsername)} · غیرفعال{" "}
          {faNum(c.skippedInactive)}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--muted)]">
          <span>ساخته شده {relativeTime(c.createdAt)}{c.source === "bot" ? " (از ربات)" : ""}</span>
          {account && <span>اکانت: {account}</span>}
          {c.finishedAt && <span>پایان {dateTime(c.finishedAt)}</span>}
          {c.joinedByUs && <span>{c.leftAt ? "اکانت از گروه خارج شد" : live ? "اکانت در گروه است" : "در انتظار خروج اکانت از گروه"}</span>}
        </div>
        {c.errorMessage && (
          <div className="mt-3">
            <Notice tone="danger">{faText(c.errorMessage)}</Notice>
          </div>
        )}
        {c.note && (
          <div className="mt-3">
            <Notice tone="info">{faText(c.note)}</Notice>
          </div>
        )}
        <div className="mt-4 grid grid-cols-2 gap-2">
          {c.unused > 0 && (
            <Link href={`/orders/new?collection=${c.id}`} className="col-span-2">
              <Button className="w-full">ساخت سفارش با {faNum(c.unused)} یوزرنیم</Button>
            </Link>
          )}
          {live && (
            <Button variant="danger" className="col-span-2" onClick={() => setConfirm("stop")}>
              توقف جمع‌آوری
            </Button>
          )}
          {!live && (
            <Button variant="ghost" className="col-span-2" onClick={() => setConfirm("delete")}>
              حذف از لیست
            </Button>
          )}
        </div>
      </Card>

      {!!data.orders.length && (
        <div>
          <SectionTitle>سفارش‌های ساخته‌شده</SectionTitle>
          <Card>
            {data.orders.map((o, i) => (
              <Link key={o.orderId} href={`/orders/${o.orderId}`} className={`press flex justify-between px-4 py-3 text-sm ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <span>سفارش {o.orderId.slice(-6)}</span>
                <span className="text-[var(--muted)]">{faNum(o.count)} یوزرنیم</span>
              </Link>
            ))}
          </Card>
        </div>
      )}

      <div>
        <SectionTitle>آخرین کاربران جمع‌آوری‌شده</SectionTitle>
        {!data.recent.length && <Empty title={live ? "هنوز کاربری اضافه نشده" : "کاربر جدیدی پیدا نشد"} />}
        {!!data.recent.length && (
          <Card>
            {data.recent.map((u, i) => (
              <div key={u.username} className={`flex items-center justify-between gap-3 px-4 py-2.5 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <span className="truncate text-sm" dir="ltr">
                  @{u.username}
                </span>
                <span className="shrink-0 text-[11px] text-[var(--muted)]">
                  {u.lastSeenAt ? relativeTime(u.lastSeenAt) : LAST_SEEN_FA[u.lastSeen] ?? u.lastSeen}
                  {u.usedAt ? " · در سفارش" : ""}
                </span>
              </div>
            ))}
          </Card>
        )}
      </div>

      <Dialog
        open={confirm === "stop"}
        title="توقف جمع‌آوری؟"
        text="خواندن پیام‌ها بعد از صفحه فعلی متوقف می‌شود و اکانت از گروه خارج می‌شود. کاربرانی که تا الان جمع شده‌اند می‌مانند."
        confirmLabel="توقف"
        danger
        busy={busy}
        onClose={() => setConfirm(null)}
        onConfirm={() => void run("stop")}
      />
      <Dialog
        open={confirm === "delete"}
        title="حذف این جمع‌آوری از لیست؟"
        text="فقط رکورد جمع‌آوری حذف می‌شود؛ کاربران جمع‌آوری‌شده می‌مانند تا دوباره جمع نشوند و هنوز برای سفارش قابل استفاده‌اند."
        confirmLabel="حذف"
        danger
        busy={busy}
        onClose={() => setConfirm(null)}
        onConfirm={() => void run("delete")}
      />
    </div>
  );
}
