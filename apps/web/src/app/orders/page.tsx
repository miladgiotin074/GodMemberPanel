"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { useApi } from "@/hooks/useApi";
import {
  Badge,
  Button,
  Card,
  Empty,
  faNum,
  FilterChips,
  Input,
  ListSkeleton,
  Notice,
  orderProgress,
  Progress,
} from "@/components/Shell";
import { relativeTime } from "@/lib/format";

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
  groupTitle: string | null;
  errorMessage: string | null;
  _count: { accounts: number };
};

type OrdersResponse = { orders: Order[]; nextCursor: string | null };

const filters = [
  { id: "all", label: "همه" },
  { id: "live", label: "جاری" },
  { id: "done", label: "تمام‌شده" },
  { id: "bad", label: "ناموفق/لغو" },
];

const LIVE = ["RUNNING", "QUEUED", "PENDING"];

export default function OrdersPage() {
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [extra, setExtra] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const params = new URLSearchParams({ limit: "30" });
  if (filter !== "all") params.set("group", filter);
  if (search) params.set("search", search);
  const path = `/api/orders?${params}`;

  const { data, error, loading, reload } = useApi<OrdersResponse>(path, {
    refreshMs: (d) => (d?.orders.some((o) => LIVE.includes(o.status)) ? 4_000 : 30_000),
  });

  // reset "load more" pages whenever the first page query changes
  useEffect(() => {
    setExtra([]);
    setCursor(null);
  }, [path]);

  const orders = [...(data?.orders || []), ...extra.filter((e) => !data?.orders.some((o) => o.id === e.id))];
  const nextCursor = cursor === null ? data?.nextCursor : cursor;

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const res = await api<OrdersResponse>(`${path}&cursor=${nextCursor}`);
      setExtra((prev) => [...prev, ...res.orders]);
      setCursor(res.nextCursor ?? "");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="space-y-3 pt-3">
      <Input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="جستجو در عنوان یا لینک گروه"
        enterKeyHint="search"
      />
      <FilterChips value={filter} onChange={setFilter} options={filters} />
      {error && !data && (
        <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
          {error}
        </Notice>
      )}
      {loading && !data && <ListSkeleton rows={5} />}
      {data && !orders.length && (
        <Empty
          title={filter === "all" && !search ? "سفارشی ثبت نشده" : "سفارشی با این مشخصات نیست"}
          hint={filter === "all" && !search ? "با دکمه «سفارش» اولین سفارش را بسازید." : "فیلتر یا عبارت جستجو را عوض کنید."}
        />
      )}
      {!!orders.length && (
        <Card>
          {orders.map((order, i) => {
            const p = orderProgress(order);
            return (
              <Link
                key={order.id}
                href={`/orders/${order.id}`}
                className={`press block px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{order.title || order.groupTitle || "بدون عنوان"}</div>
                    <div className="mt-0.5 truncate text-[12px] text-[var(--muted)]" dir="ltr">
                      {order.groupLink}
                    </div>
                  </div>
                  <Badge tone={order.status}>{order.status}</Badge>
                </div>
                <div className="mt-3">
                  <Progress segments={p.segments} />
                </div>
                <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-[var(--muted)]">
                  <span>
                    <span className="text-[var(--ok)]">{faNum(order.successCount)} موفق</span>
                    {order.failedCount > 0 && <span className="text-[var(--danger)]"> · {faNum(order.failedCount)} ناموفق</span>}
                  </span>
                  <span className="tabular-nums">
                    {faNum(p.done)} / {faNum(order.totalTargets)} · {relativeTime(order.createdAt)}
                  </span>
                </div>
              </Link>
            );
          })}
        </Card>
      )}
      {nextCursor && (
        <Button variant="ghost" className="w-full" loading={loadingMore} onClick={() => void loadMore()}>
          موارد بیشتر
        </Button>
      )}
    </div>
  );
}
