"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import {
  Badge,
  Card,
  Empty,
  faNum,
  ListSkeleton,
  Notice,
  Progress,
  SectionTitle,
  Skeleton,
  Stat,
  statusLabel,
} from "@/components/Shell";
import { useAuth } from "@/components/AuthProvider";

type Dashboard = {
  totalAccounts: number;
  runningOrders: number;
  invitesToday: number;
  accountStats: Record<string, number>;
  orderStats: Record<string, number>;
  recentOrders: Array<{
    id: string;
    title: string | null;
    status: string;
    totalTargets: number;
    successCount: number;
    failedCount: number;
    createdAt: string;
  }>;
};

export default function DashboardPage() {
  const { admin } = useAuth();
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Dashboard>("/api/dashboard")
      .then(setData)
      .catch((e) => setError(e.message));
  }, []);

  const name = admin?.displayName || admin?.username || "ادمین";
  const alerts = Object.entries(data?.accountStats || {}).filter(([status, count]) => count > 0 && status !== "ACTIVE");

  return (
    <div className="space-y-5 pt-3">
      <div>
        <div className="text-sm text-[var(--muted)]">سلام</div>
        <div className="text-[26px] font-semibold leading-tight">{name}</div>
        {data && (
          <div className="mt-1 text-[12px] text-[var(--muted)]">
            {Object.entries(data.orderStats)
              .filter(([, count]) => count > 0)
              .map(([status, count]) => `${faNum(count)} ${statusLabel[status] || status}`)
              .join(" · ") || "سفارشی ثبت نشده"}
          </div>
        )}
      </div>

      {error && <Notice tone="danger">{error}</Notice>}
      {!data && !error && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[68px] rounded-2xl" />
            ))}
          </div>
          <ListSkeleton rows={3} />
        </div>
      )}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="اکانت‌ها" value={data.totalAccounts} />
            <Stat label="فعال" value={data.accountStats.ACTIVE || 0} tone="ok" />
            <Stat label="سفارش جاری" value={data.runningOrders} tone="warn" />
            <Stat label="دعوت امروز" value={data.invitesToday} tone="ok" />
          </div>

          {!!alerts.length && (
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
          )}

          <div className="grid grid-cols-2 gap-3">
            <Link href="/orders/new" className="press rounded-3xl bg-[var(--accent)] px-4 py-4 text-[var(--on-accent)]">
              <div className="text-sm font-semibold">سفارش جدید</div>
              <div className="mt-1 text-[12px] opacity-80">دعوت به گروه</div>
            </Link>
            <Link href="/accounts" className="press rounded-3xl bg-[var(--surface)] px-4 py-4">
              <div className="text-sm font-semibold">استخر اکانت</div>
              <div className="mt-1 text-[12px] text-[var(--muted)]">{faNum(data.totalAccounts)} اکانت</div>
            </Link>
          </div>

          <div>
            <SectionTitle
              action={
                <Link href="/orders" className="text-[12px] font-medium text-[var(--accent)]">
                  همه
                </Link>
              }
            >
              آخرین سفارش‌ها
            </SectionTitle>
            {data.recentOrders.length === 0 && <Empty title="هنوز سفارشی نیست" hint="دکمه سبز یا کارت سفارش جدید را بزنید" />}
            {!!data.recentOrders.length && (
              <Card>
                {data.recentOrders.map((order, i) => {
                  const pct = order.totalTargets ? Math.round((order.successCount / order.totalTargets) * 100) : 0;
                  return (
                    <Link
                      key={order.id}
                      href={`/orders/${order.id}`}
                      className={`press block px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{order.title || "بدون عنوان"}</div>
                          <div className="mt-0.5 text-[12px] text-[var(--muted)]">
                            {faNum(order.successCount)} از {faNum(order.totalTargets)} ·{" "}
                            {new Date(order.createdAt).toLocaleDateString("fa-IR")}
                          </div>
                        </div>
                        <Badge tone={order.status}>{order.status}</Badge>
                      </div>
                      <div className="mt-2">
                        <Progress value={pct} />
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
