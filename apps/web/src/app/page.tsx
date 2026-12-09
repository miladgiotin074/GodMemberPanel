"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { Badge, Button, Card, Stat } from "@/components/Shell";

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
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Dashboard>("/api/dashboard")
      .then(setData)
      .catch((e) => setError(e.message));
  }, []);

  if (error) return <Card className="text-[var(--danger)]">{error}</Card>;
  if (!data) return <Card className="text-[var(--muted)]">در حال بارگذاری داشبورد…</Card>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="اکانت‌ها" value={data.totalAccounts} />
        <Stat label="سفارش فعال" value={data.runningOrders} tone="warn" />
        <Stat label="دعوت امروز" value={data.invitesToday} tone="ok" />
        <Stat
          label="اکانت فعال"
          value={data.accountStats.ACTIVE || 0}
          tone="ok"
        />
      </div>

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold">آخرین سفارش‌ها</h2>
          <Link href="/orders/new">
            <Button>سفارش جدید</Button>
          </Link>
        </div>
        <div className="space-y-2">
          {data.recentOrders.length === 0 && (
            <div className="text-sm text-[var(--muted)]">هنوز سفارشی ثبت نشده.</div>
          )}
          {data.recentOrders.map((o) => (
            <Link
              key={o.id}
              href={`/orders/${o.id}`}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-[var(--bg-soft)] px-3 py-3 transition hover:border-[var(--accent)]/40"
            >
              <div>
                <div className="font-medium">{o.title || o.id.slice(0, 8)}</div>
                <div className="text-xs text-[var(--muted)]">
                  {o.successCount}/{o.totalTargets} موفق · {new Date(o.createdAt).toLocaleString("fa-IR")}
                </div>
              </div>
              <Badge tone={o.status}>{o.status}</Badge>
            </Link>
          ))}
        </div>
      </Card>
    </div>
  );
}
