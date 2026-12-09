"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { Badge, Card, Empty, faNum, FilterChips, ListSkeleton, Notice, Progress } from "@/components/Shell";

type Order = {
  id: string;
  title: string | null;
  status: string;
  totalTargets: number;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  createdAt: string;
  groupLink: string;
};

const filters = [
  { id: "all", label: "همه" },
  { id: "live", label: "جاری" },
  { id: "done", label: "تمام" },
  { id: "bad", label: "مشکل‌دار" },
];

function matchFilter(status: string, filter: string) {
  if (filter === "live") return ["RUNNING", "QUEUED", "PAUSED", "PENDING"].includes(status);
  if (filter === "done") return status === "COMPLETED";
  if (filter === "bad") return status === "FAILED" || status === "CANCELLED";
  return true;
}

export default function OrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("all");

  useEffect(() => {
    api<{ orders: Order[] }>("/api/orders")
      .then((d) => setOrders(d.orders))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const visible = useMemo(() => orders.filter((order) => matchFilter(order.status, filter)), [orders, filter]);

  return (
    <div className="space-y-3 pt-3">
      <FilterChips value={filter} onChange={setFilter} options={filters} />
      {error && <Notice tone="danger">{error}</Notice>}
      {loading && <ListSkeleton rows={5} />}
      {!loading && !error && !orders.length && <Empty title="سفارشی ثبت نشده" hint="با دکمه + یک سفارش بسازید" />}
      {!loading && !error && !!orders.length && !visible.length && (
        <Empty title="در این وضعیت سفارشی نیست" hint="فیلتر دیگری را انتخاب کنید" />
      )}
      {!!visible.length && (
        <Card>
          {visible.map((order, i) => {
            const done = order.successCount + order.failedCount + order.skippedCount;
            const pct = order.totalTargets ? Math.round((done / order.totalTargets) * 100) : 0;
            return (
              <Link
                key={order.id}
                href={`/orders/${order.id}`}
                className={`press block px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{order.title || "بدون عنوان"}</div>
                    <div className="mt-0.5 truncate text-[12px] text-[var(--muted)]" dir="ltr">
                      {order.groupLink}
                    </div>
                  </div>
                  <Badge tone={order.status}>{order.status}</Badge>
                </div>
                <div className="mt-3">
                  <Progress value={pct} />
                </div>
                <div className="mt-2 flex justify-between text-[11px] text-[var(--muted)]">
                  <span>موفق {faNum(order.successCount)}</span>
                  <span>خطا {faNum(order.failedCount)}</span>
                  <span>
                    {faNum(done)}/{faNum(order.totalTargets)}
                  </span>
                </div>
              </Link>
            );
          })}
        </Card>
      )}
    </div>
  );
}
