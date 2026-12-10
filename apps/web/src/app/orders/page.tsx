"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import { Button, Card, Dialog, Empty, FilterChips, haptic, Input, ListSkeleton, Notice, StickyBar } from "@/components/Shell";
import { OrderRow, StaleChip, type OrderSummary } from "@/components/bits";
import { toast } from "@/components/Toast";
import { faNum } from "@/lib/format";

type OrdersResponse = { orders: OrderSummary[]; nextCursor: string | null; counts: Record<string, number> };

const filters = [
  { id: "all", label: "همه" },
  { id: "running", label: "در حال اجرا" },
  { id: "scheduled", label: "زمان‌بندی‌شده" },
  { id: "paused", label: "متوقف" },
  { id: "done", label: "تمام‌شده" },
  { id: "bad", label: "ناموفق/لغو" },
];

const LIVE = ["RUNNING", "QUEUED", "PENDING", "SCHEDULED"];
const PAGE = 30;

function OrdersList() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filter = params.get("f") || "all";
  const search = params.get("q") || "";
  const [query, setQuery] = useState(search);
  const [pages, setPages] = useState(1);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<null | "pause" | "resume" | "cancel">(null);
  const [busy, setBusy] = useState(false);

  // Filters and search live in the URL: back / reload keeps them
  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value && !(key === "f" && value === "all")) next.set(key, value);
    else next.delete(key);
    router.replace(`${pathname}${next.size ? `?${next}` : ""}`, { scroll: false });
  };

  useEffect(() => {
    const t = setTimeout(() => {
      if (query.trim() !== search) setParam("q", query.trim());
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useEffect(() => {
    setPages(1);
    setSelected(new Set());
  }, [filter, search]);

  const groupMap: Record<string, string> = { running: "running", scheduled: "scheduled", paused: "paused", done: "done", bad: "bad" };
  const qs = new URLSearchParams({ limit: String(Math.min(PAGE * pages, 200)) });
  if (groupMap[filter]) qs.set("group", groupMap[filter]);
  if (search) qs.set("search", search);
  const path = `/api/orders?${qs}`;

  // Every loaded page refreshes together (one request with a bigger limit)
  const { data, error, loading, reload, stale, updatedAt } = useApi<OrdersResponse>(path, {
    keepPrevious: true,
    refreshMs: (d) => (d?.orders.some((o) => LIVE.includes(o.status)) ? 8_000 : 30_000),
  });
  const orders = data?.orders ?? [];
  const counts = data?.counts ?? {};
  const options = useMemo(
    () =>
      filters.map((f) => ({
        ...f,
        count:
          f.id === "running"
            ? (counts.RUNNING || 0) + (counts.QUEUED || 0) + (counts.PENDING || 0)
            : f.id === "scheduled"
              ? counts.SCHEDULED
              : f.id === "paused"
                ? counts.PAUSED
                : undefined,
      })),
    [counts],
  );

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      haptic("select");
      return next;
    });

  async function runBulk() {
    if (!bulk) return;
    setBusy(true);
    try {
      const res = await api<{ ok: number; failed: number }>("/api/orders/bulk", { method: "POST", body: { ids: [...selected], action: bulk } });
      toast(res.failed ? `${faNum(res.ok)} انجام شد · ${faNum(res.failed)} در این وضعیت ممکن نبود` : `${faNum(res.ok)} سفارش انجام شد`, res.failed ? "warn" : "ok");
      setBulk(null);
      setSelecting(false);
      setSelected(new Set());
      invalidate("/api/orders");
      await reload();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "انجام نشد", "danger");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 pt-3">
      <div className="flex gap-2">
        <Input
          type="search"
          aria-label="جستجوی سفارش"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="جستجو در عنوان یا لینک گروه"
          enterKeyHint="search"
        />
        <Button
          variant={selecting ? "soft" : "ghost"}
          className="shrink-0"
          onClick={() => {
            setSelecting((v) => !v);
            setSelected(new Set());
          }}
        >
          {selecting ? "پایان انتخاب" : "انتخاب"}
        </Button>
      </div>
      <FilterChips value={filter} onChange={(v) => setParam("f", v)} options={options} />
      <StaleChip stale={stale} updatedAt={updatedAt} onRetry={() => void reload()} />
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
          {orders.map((order, i) => (
            <OrderRow
              key={order.id}
              order={order}
              first={i === 0}
              leading={
                selecting ? (
                  <label className="flex items-center ps-4">
                    <input
                      type="checkbox"
                      aria-label="انتخاب سفارش"
                      checked={selected.has(order.id)}
                      onChange={() => toggle(order.id)}
                      className="h-5 w-5 accent-[var(--accent)]"
                    />
                  </label>
                ) : undefined
              }
            />
          ))}
        </Card>
      )}
      {data?.nextCursor && pages * PAGE < 200 && (
        <Button variant="ghost" className="w-full" loading={loading} onClick={() => setPages((p) => p + 1)}>
          موارد بیشتر
        </Button>
      )}

      {selecting && selected.size > 0 && (
        <StickyBar>
          <div className="grid grid-cols-3 gap-2 rounded-3xl bg-[var(--surface-2)] p-2">
            <Button size="sm" variant="ghost" onClick={() => setBulk("pause")}>
              توقف ({faNum(selected.size)})
            </Button>
            <Button size="sm" variant="soft" onClick={() => setBulk("resume")}>
              ادامه
            </Button>
            <Button size="sm" variant="danger" onClick={() => setBulk("cancel")}>
              لغو
            </Button>
          </div>
        </StickyBar>
      )}

      <Dialog
        open={bulk !== null}
        title={bulk === "cancel" ? "لغو سفارش‌ها" : bulk === "pause" ? "توقف سفارش‌ها" : "ادامه سفارش‌ها"}
        text={`${faNum(selected.size)} سفارش انتخاب شده. سفارش‌هایی که در این وضعیت نیستند تغییر نمی‌کنند.${bulk === "cancel" ? " لغو قابل برگشت نیست." : ""}`}
        confirmLabel={bulk === "cancel" ? "لغو کن" : "انجام بده"}
        danger={bulk === "cancel"}
        busy={busy}
        onClose={() => setBulk(null)}
        onConfirm={() => void runBulk()}
      />
    </div>
  );
}

export default function OrdersPage() {
  return (
    <Suspense fallback={<div className="pt-3"><ListSkeleton rows={5} /></div>}>
      <OrdersList />
    </Suspense>
  );
}
