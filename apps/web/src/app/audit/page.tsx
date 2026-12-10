"use client";

import { useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { useApi } from "@/hooks/useApi";
import { Button, Card, Empty, FilterChips, ListSkeleton, Notice } from "@/components/Shell";
import { dateTime, faNum } from "@/lib/format";

type Action = {
  id: string;
  adminName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
};
type Page = { actions: Action[]; nextCursor: string | null };

const ACTION_FA: Record<string, string> = {
  "order.create": "ساخت سفارش",
  "order.edit": "ویرایش سفارش",
  "order.pause": "توقف سفارش",
  "order.resume": "ادامه سفارش",
  "order.cancel": "لغو سفارش",
  "order.retry": "تلاش مجدد سفارش",
  "order.delete": "حذف سفارش",
  "order.clone": "سفارش از روی سفارش قبلی",
  "order.add_targets": "افزودن هدف",
  "order.start_now": "شروع فوری سفارش",
  "order.bulk_pause": "توقف گروهی سفارش‌ها",
  "order.bulk_resume": "ادامه گروهی سفارش‌ها",
  "order.bulk_cancel": "لغو گروهی سفارش‌ها",
  "account.import": "ایمپورت اکانت",
  "account.delete": "حذف اکانت",
  "account.enable": "روشن کردن اکانت",
  "account.disable": "خاموش کردن اکانت",
  "account.label": "تغییر نام اکانت",
  "account.cleanup": "حذف اکانت‌های خراب",
  "account.health_all": "بررسی همه اکانت‌ها",
  "account.delete_by_country": "حذف اکانت‌های غیر ایرانی",
  "settings.update": "تغییر تنظیمات",
  "admin.create": "افزودن ادمین",
  "admin.update": "تغییر ادمین",
  "admin.delete": "حذف ادمین",
  "blacklist.add": "افزودن به لیست سیاه",
  "blacklist.remove": "حذف از لیست سیاه",
  "blacklist.clear": "خالی کردن لیست سیاه",
  "memory.clear_group": "فراموش کردن حافظه گروه",
  "memory.clear_targets": "فراموش کردن حریم خصوصی / نامعتبر",
  "collection.start": "شروع جمع‌آوری",
  "collection.stop": "توقف جمع‌آوری",
  "collection.delete": "حذف جمع‌آوری",
};

const FILTERS = [
  { id: "", label: "همه" },
  { id: "order", label: "سفارش‌ها" },
  { id: "account", label: "اکانت‌ها" },
  { id: "settings", label: "تنظیمات" },
  { id: "admin", label: "ادمین‌ها" },
  { id: "blacklist", label: "لیست سیاه" },
];

function summary(a: Action) {
  const d = a.details ?? {};
  const parts: string[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (v == null || typeof v === "object") {
      if (Array.isArray(v) && k === "fields") parts.push(`${faNum(v.length)} فیلد`);
      if (Array.isArray(v) && k === "ids") parts.push(`${faNum(v.length)} مورد`);
      continue;
    }
    parts.push(`${k}: ${typeof v === "number" ? faNum(v) : String(v)}`);
  }
  return parts.slice(0, 4).join(" · ");
}

export default function AuditPage() {
  const { admin } = useAuth();
  const isSuper = admin?.role === "SUPER_ADMIN";
  const [filter, setFilter] = useState("");
  const { data, error, loading } = useApi<Page>(isSuper ? `/api/audit${filter ? `?action=${filter}` : ""}` : null, { keepPrevious: true });
  const [more, setMore] = useState<Action[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [prevFilter, setPrevFilter] = useState(filter);
  if (prevFilter !== filter) {
    setPrevFilter(filter);
    setMore([]);
    setCursor(undefined);
  }

  if (!isSuper) {
    return (
      <div className="pt-3">
        <Empty title="دسترسی ندارید" hint="فقط مدیر ارشد گزارش کارها را می‌بیند." />
      </div>
    );
  }

  const actions = [...(data?.actions ?? []), ...more.filter((m) => !data?.actions.some((x) => x.id === m.id))];
  const next = cursor === undefined ? data?.nextCursor : cursor;

  async function loadMore() {
    if (!next) return;
    const res = await api<Page>(`/api/audit?cursor=${next}${filter ? `&action=${filter}` : ""}`);
    setMore((prev) => [...prev, ...res.actions]);
    setCursor(res.nextCursor);
  }

  return (
    <div className="space-y-3 pt-3">
      <FilterChips value={filter} onChange={setFilter} options={FILTERS} />
      {error && !data && <Notice tone="danger">{error}</Notice>}
      {loading && !data && <ListSkeleton rows={6} />}
      {data && !actions.length && <Empty title="کاری ثبت نشده" />}
      {!!actions.length && (
        <Card>
          {actions.map((a, i) => {
            const body = (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{ACTION_FA[a.action] ?? a.action}</span>
                  <span className="shrink-0 text-[11px] text-[var(--muted)]">{dateTime(a.createdAt)}</span>
                </div>
                <div className="mt-0.5 truncate text-[12px] text-[var(--muted)]">
                  {a.adminName || "—"}
                  {summary(a) ? ` · ${summary(a)}` : ""}
                </div>
              </>
            );
            const cls = `block px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`;
            return a.targetType === "order" && a.targetId && a.action !== "order.delete" ? (
              <Link key={a.id} href={`/orders/${a.targetId}`} className={`press ${cls}`}>
                {body}
              </Link>
            ) : (
              <div key={a.id} className={cls}>
                {body}
              </div>
            );
          })}
        </Card>
      )}
      {next && (
        <Button variant="ghost" className="w-full" onClick={() => void loadMore()}>
          موارد قدیمی‌تر
        </Button>
      )}
    </div>
  );
}
