"use client";

import Link from "next/link";
import {
  Badge,
  Card,
  ChevronIcon,
  Empty,
  faNum,
  ListSkeleton,
  Notice,
  orderProgress,
  Progress,
  SectionTitle,
  Skeleton,
  Stat,
  statusLabel,
} from "@/components/Shell";
import { useAuth } from "@/components/AuthProvider";
import { useApi } from "@/hooks/useApi";
import { relativeTime } from "@/lib/format";

type Dashboard = {
  totalAccounts: number;
  availableAccounts: number;
  runningOrders: number;
  invitesToday: number;
  attemptsToday: number;
  successRateToday: number | null;
  accountStats: Record<string, number>;
  orderStats: Record<string, number>;
  setupIssues: string[];
  recentOrders: Array<{
    id: string;
    title: string | null;
    groupTitle: string | null;
    groupLink: string;
    status: string;
    totalTargets: number;
    successCount: number;
    failedCount: number;
    skippedCount: number;
    createdAt: string;
  }>;
};

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return "شب بخیر";
  if (h < 12) return "صبح بخیر";
  if (h < 17) return "روز بخیر";
  return "عصر بخیر";
}

export default function DashboardPage() {
  const { admin } = useAuth();
  const { data, error, reload } = useApi<Dashboard>("/api/dashboard", {
    // refresh quickly while something is running, slowly otherwise
    refreshMs: (d) => (d?.runningOrders ? 5_000 : 30_000),
  });

  const name = admin?.displayName || admin?.username || "ادمین";
  const alerts = Object.entries(data?.accountStats || {}).filter(([status, count]) => count > 0 && status !== "ACTIVE");

  return (
    <div className="space-y-5 pt-4">
      <div>
        <div className="text-sm text-[var(--muted)]">{greeting()}</div>
        <div className="text-[26px] font-semibold leading-tight">{name}</div>
        {data && (
          <div className="mt-1 text-[12px] text-[var(--muted)]">
            {Object.entries(data.orderStats)
              .filter(([, count]) => count > 0)
              .map(([status, count]) => `${faNum(count)} ${statusLabel[status] || status}`)
              .join(" · ") || "هنوز سفارشی ثبت نشده"}
          </div>
        )}
      </div>

      {error && !data && (
        <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
          {error}
        </Notice>
      )}

      {!data && !error && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[84px] rounded-2xl" />
            ))}
          </div>
          <ListSkeleton rows={3} />
        </div>
      )}

      {data && (
        <>
          {data.setupIssues.includes("API_CREDENTIALS") && (
            <Link href="/settings" className="block">
              <Notice tone="warn" action={<ChevronIcon />}>
                api_id و api_hash تلگرام تنظیم نشده‌اند؛ بدون آن‌ها هیچ اکانتی وصل نمی‌شود.
              </Notice>
            </Link>
          )}
          {data.setupIssues.includes("NO_ACCOUNTS") && (
            <Link href="/accounts?tab=add" className="block">
              <Notice tone="info" action={<ChevronIcon />}>
                هنوز اکانتی در استخر نیست. اول چند سشن اضافه کنید.
              </Notice>
            </Link>
          )}

          <div className="grid grid-cols-2 gap-3">
            <Stat label="دعوت موفق امروز" value={data.invitesToday} tone="ok" sub={data.successRateToday != null ? `نرخ موفقیت ${faNum(data.successRateToday)}٪` : "هنوز تلاشی نشده"} />
            <Stat label="سفارش جاری" value={data.runningOrders} tone={data.runningOrders ? "info" : "default"} sub={data.runningOrders ? "در حال اجرا یا در صف" : "سفارش فعالی نیست"} />
            <Stat label="اکانت آماده" value={data.availableAccounts} tone="ok" sub={`از ${faNum(data.totalAccounts)} اکانت`} />
            <Stat label="اکانت فعال" value={data.accountStats.ACTIVE || 0} sub={`${faNum(data.attemptsToday)} تلاش امروز`} />
          </div>

          {!!alerts.length && (
            <div>
              <SectionTitle>اکانت‌های نیازمند توجه</SectionTitle>
              <div className="-mx-4 flex gap-2 overflow-x-auto px-4">
                {alerts.map(([status, count]) => (
                  <Link
                    key={status}
                    href={`/accounts?status=${status}`}
                    className="press shrink-0 rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[12px] text-[var(--warn)]"
                  >
                    {faNum(count)} {statusLabel[status] || status}
                  </Link>
                ))}
              </div>
            </div>
          )}

          <div>
            <SectionTitle
              action={
                <Link href="/orders" className="text-[12px] font-medium text-[var(--accent)]">
                  همه سفارش‌ها
                </Link>
              }
            >
              آخرین سفارش‌ها
            </SectionTitle>
            {data.recentOrders.length === 0 && (
              <Empty
                title="هنوز سفارشی نیست"
                hint="با دکمه «سفارش» پایین صفحه اولین سفارش را بسازید."
              />
            )}
            {!!data.recentOrders.length && (
              <Card>
                {data.recentOrders.map((order, i) => {
                  const p = orderProgress(order);
                  return (
                    <Link
                      key={order.id}
                      href={`/orders/${order.id}`}
                      className={`press block px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{order.title || order.groupTitle || order.groupLink}</div>
                          <div className="mt-0.5 text-[12px] text-[var(--muted)]">
                            {faNum(order.successCount)} موفق از {faNum(order.totalTargets)} · {relativeTime(order.createdAt)}
                          </div>
                        </div>
                        <Badge tone={order.status}>{order.status}</Badge>
                      </div>
                      <div className="mt-2.5">
                        <Progress segments={p.segments} />
                      </div>
                    </Link>
                  );
                })}
              </Card>
            )}
          </div>
        </>
      )}
    </div>
  );
}
