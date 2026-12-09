"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { Badge, Button, Card } from "@/components/Shell";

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

export default function OrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ orders: Order[] }>("/api/orders")
      .then((d) => setOrders(d.orders))
      .catch((e) => setError(e.message));
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">سفارش‌ها</h2>
        <Link href="/orders/new">
          <Button>افزودن سفارش</Button>
        </Link>
      </div>

      {error && <Card className="text-[var(--danger)]">{error}</Card>}

      <div className="space-y-2">
        {orders.map((o) => (
          <Link key={o.id} href={`/orders/${o.id}`}>
            <Card className="mb-2 transition hover:border-[var(--accent)]/40">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-medium">{o.title || "بدون عنوان"}</div>
                  <div className="mt-1 text-xs text-[var(--muted)] break-all">{o.groupLink}</div>
                  <div className="mt-2 text-xs text-[var(--muted)]">
                    موفق {o.successCount} · ناموفق {o.failedCount} · اسکیپ {o.skippedCount} از{" "}
                    {o.totalTargets}
                  </div>
                </div>
                <Badge tone={o.status}>{o.status}</Badge>
              </div>
            </Card>
          </Link>
        ))}
        {!orders.length && !error && (
          <Card className="text-sm text-[var(--muted)]">سفارشی نیست.</Card>
        )}
      </div>
    </div>
  );
}
