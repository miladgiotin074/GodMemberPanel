"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import {
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  Field,
  FilterChips,
  haptic,
  Input,
  ListSkeleton,
  Notice,
  reasonText,
  SectionTitle,
  Segmented,
  Sheet,
  SheetAction,
  StickyBar,
  statusLabel,
  TextArea,
} from "@/components/Shell";
import { StaleChip } from "@/components/bits";
import { useAuth } from "@/components/AuthProvider";
import { toast } from "@/components/Toast";
import { dateTime, faNum, faText, relativeTime } from "@/lib/format";

type Usage = { invites1h: number; invites24h: number; adds24h: number; joins24h: number; contacts24h: number };

type Account = {
  id: string;
  phone: string | null;
  label: string | null;
  username: string | null;
  telegramUserId: string | null;
  status: string;
  statusReason: string | null;
  floodWaitUntil: string | null;
  coolingUntil: string | null;
  contactsBlockedUntil: string | null;
  usage: Usage;
  availability: "ready" | "limit" | "resting" | "dead" | "disabled";
  freesAt: string | null;
  busy: boolean;
  lastUsedAt: string | null;
  lastHealthAt: string | null;
  successCount: number;
  failCount: number;
  createdAt: string;
};

type Limits = { invitesPerHour: number; invitesPer24h: number; addsPer24h: number; joinsPer24h: number; contactsPer24h: number };
type AccountsResponse = {
  accounts: Account[];
  total: number;
  nextCursor: string | null;
  stats: Record<string, number>;
  availability: Record<string, number>;
  limits: Limits;
};
type ImportResult = {
  imported: number;
  restored?: number;
  duplicates: number;
  invalid: number;
  errors: Array<{ line: number; reason: string }>;
};

const FILTERS = [
  { id: "all", label: "همه" },
  { id: "ready", label: "آماده" },
  { id: "limit", label: "به سقف رسیده" },
  { id: "resting", label: "در استراحت" },
  { id: "busy", label: "در حال کار" },
  { id: "in_order", label: "در سفارش" },
  { id: "never_checked", label: "بررسی‌نشده" },
  { id: "idle", label: "بی‌کار ۷ روز" },
  { id: "dead", label: "خراب" },
  { id: "disabled", label: "خاموش" },
  { id: "foreign", label: "غیر ایرانی" },
  { id: "no_phone", label: "بدون شماره" },
];

const SORTS = [
  { id: "created", label: "جدیدترین" },
  { id: "last_used", label: "آخرین استفاده" },
  { id: "success_rate", label: "نرخ موفقیت" },
  { id: "adds24h", label: "ادد ۲۴ ساعت" },
  { id: "invites24h", label: "دعوت ۲۴ ساعت" },
];

const AVAIL_FA: Record<Account["availability"], string> = {
  ready: "آماده",
  limit: "به سقف رسیده",
  resting: "در استراحت",
  dead: "خراب",
  disabled: "خاموش",
};

function title(a: { label: string | null; phone: string | null; username: string | null; id: string }) {
  return a.label || a.phone || (a.username ? `@${a.username}` : a.id.slice(0, 8));
}

function UsageChip({ label, used, cap }: { label: string; used: number; cap?: number }) {
  const full = cap != null && used >= cap;
  return (
    <span className={full ? "font-medium text-[var(--warn)]" : undefined}>
      {label} {faNum(used)}
      {cap != null ? `/${faNum(cap)}` : ""}
    </span>
  );
}

/** JSON session files (array or one object) → one JSON object per line, so a bad entry is one bad line */
async function readImportFile(file: File) {
  const text = await file.text();
  const t = text.trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    try {
      const parsed = JSON.parse(t) as unknown;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return list.map((o) => (typeof o === "string" ? o : JSON.stringify(o))).join("\n");
    } catch {
      /* not JSON: lines */
    }
  }
  return text;
}

function AccountsInner() {
  const { admin } = useAuth();
  const isSuper = admin?.role === "SUPER_ADMIN";
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const tab = params.get("tab") === "add" ? "add" : "list";
  const filter = params.get("filter") || "all";
  const status = params.get("status") || "";
  const sort = params.get("sort") || "created";
  const search = params.get("q") || "";
  const [query, setQuery] = useState(search);
  const [pages, setPages] = useState<Account[][]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [detailId, setDetailId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | { kind: "delete" | "cleanup" | "bulk-delete" | "bulk-disable"; id?: string }>(null);
  const [bulkLabel, setBulkLabel] = useState<string | null>(null);
  const [countryPlan, setCountryPlan] = useState<null | { keep: number; foreign: number; unknown: number }>(null);
  const [includeUnknown, setIncludeUnknown] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const setParam = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(updates)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    router.replace(`${pathname}${next.size ? `?${next}` : ""}`, { scroll: false });
  };

  useEffect(() => {
    const t = setTimeout(() => {
      if (query.trim() !== search) setParam({ q: query.trim() || null });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const qs = new URLSearchParams({ limit: "50", sort });
  if (filter !== "all") qs.set("filter", filter);
  if (status) qs.set("status", status);
  if (search) qs.set("search", search);
  const path = `/api/accounts?${qs}`;
  const { data, error, loading, reload, stale, updatedAt } = useApi<AccountsResponse>(tab === "list" ? path : null, { refreshMs: 30_000, keepPrevious: true });

  useEffect(() => {
    setPages([]);
    setCursor(null);
    setSelected(new Set());
  }, [path]);

  const accounts = useMemo(() => {
    const first = data?.accounts ?? [];
    const seen = new Set(first.map((a) => a.id));
    return [...first, ...pages.flat().filter((a) => !seen.has(a.id))];
  }, [data, pages]);
  const nextCursor = pages.length ? cursor : (data?.nextCursor ?? null);
  const limits = data?.limits;
  const stats = data?.stats ?? {};
  const availability = data?.availability ?? {};
  const totalAll = Object.values(stats).reduce((a, b) => a + b, 0);
  const deadCount = (stats.DEAD_SESSION || 0) + (stats.BANNED || 0);

  async function loadMore() {
    if (!nextCursor) return;
    setBusy("more");
    try {
      const res = await api<AccountsResponse>(`${path}&cursor=${nextCursor}`);
      setPages((prev) => [...prev, res.accounts]);
      setCursor(res.nextCursor);
    } catch (e) {
      toast(e instanceof Error ? e.message : "بارگذاری نشد", "danger");
    } finally {
      setBusy(null);
    }
  }

  function refreshAll() {
    invalidate("/api/accounts");
    invalidate("/api/dashboard");
    setPages([]);
    setCursor(null);
    void reload();
  }

  async function run<T>(key: string, fn: () => Promise<T>, ok?: (r: T) => string) {
    setBusy(key);
    try {
      const r = await fn();
      if (ok) toast(ok(r));
      refreshAll();
      return r;
    } catch (e) {
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function bulk(action: "enable" | "disable" | "health" | "label" | "delete", label?: string | null) {
    const ids = [...selected];
    const r = await run(
      `bulk-${action}`,
      () => api<{ updated?: number; queued?: number; deleted?: number; skipped?: Array<{ id: string; code: string }> }>("/api/accounts/bulk", { method: "POST", body: { ids, action, label } }),
      (res) =>
        action === "delete"
          ? `${faNum(res.deleted ?? 0)} اکانت حذف شد${res.skipped?.length ? ` · ${faNum(res.skipped.length)} مشغول یا در سفارش بود` : ""}`
          : action === "health"
            ? `بررسی ${faNum(res.queued ?? 0)} اکانت در پس‌زمینه شروع شد`
            : `${faNum(res.updated ?? 0)} اکانت تغییر کرد`,
    );
    if (r) {
      setSelected(new Set());
      setSelecting(false);
      setConfirm(null);
      setBulkLabel(null);
    }
  }

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      haptic("select");
      return next;
    });

  const statusChips = useMemo(
    () => [
      { id: "", label: "همه وضعیت‌ها", count: totalAll },
      ...["ACTIVE", "FLOOD_WAIT", "COOLING", "DISABLED", "DEAD_SESSION", "BANNED"].filter((k) => stats[k]).map((k) => ({ id: k, label: statusLabel[k] || k, count: stats[k] })),
    ],
    [stats, totalAll],
  );

  return (
    <div className="space-y-3 pt-3">
      <Segmented
        value={tab}
        onChange={(v) => setParam({ tab: v === "add" ? "add" : null })}
        options={[
          { id: "list", label: `لیست${totalAll ? ` (${faNum(totalAll)})` : ""}` },
          { id: "add", label: "افزودن" },
        ]}
      />

      {tab === "add" && <AddAccounts onDone={() => setParam({ tab: null })} />}

      {tab === "list" && (
        <>
          <div className="flex gap-2">
            <Input type="search" aria-label="جستجوی اکانت" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="جستجو نام، شماره یا یوزرنیم" enterKeyHint="search" />
            <Button
              variant={selecting ? "soft" : "ghost"}
              className="shrink-0"
              onClick={() => {
                setSelecting((v) => !v);
                setSelected(new Set());
              }}
            >
              {selecting ? "پایان" : "انتخاب"}
            </Button>
          </div>
          <FilterChips
            value={filter}
            onChange={(v) => setParam({ filter: v === "all" ? null : v })}
            options={FILTERS.map((f) => ({ ...f, count: ["ready", "limit", "resting", "dead", "disabled"].includes(f.id) ? availability[f.id] : undefined }))}
          />
          <div className="flex items-center gap-2">
            <select
              aria-label="وضعیت"
              value={status}
              onChange={(e) => setParam({ status: e.target.value || null })}
              className="h-9 min-w-0 flex-1 rounded-xl bg-[var(--surface-2)] px-2 text-[13px] text-[var(--text)] outline-none"
            >
              {statusChips.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label} ({faNum(c.count ?? 0)})
                </option>
              ))}
            </select>
            <select
              aria-label="مرتب‌سازی"
              value={sort}
              onChange={(e) => setParam({ sort: e.target.value === "created" ? null : e.target.value })}
              className="h-9 min-w-0 flex-1 rounded-xl bg-[var(--surface-2)] px-2 text-[13px] text-[var(--text)] outline-none"
            >
              {SORTS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>

          {totalAll > 0 && !selecting && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                loading={busy === "health-all"}
                onClick={() =>
                  void run("health-all", () => api<{ queued: number }>("/api/accounts/health-all", { method: "POST", body: {} }), (r) => `بررسی ${faNum(r.queued)} اکانت در پس‌زمینه شروع شد`)
                }
              >
                بررسی همه
              </Button>
              {isSuper && (
                <Button
                  size="sm"
                  variant="danger"
                  loading={busy === "country-plan"}
                  onClick={() => {
                    setBusy("country-plan");
                    setIncludeUnknown(false);
                    api<{ keep: number; foreign: number; unknown: number }>("/api/accounts/delete-by-country", { method: "POST", body: { keepCountryCode: "98", dryRun: true } })
                      .then(setCountryPlan)
                      .catch((e) => toast(e instanceof Error ? e.message : "انجام نشد", "danger"))
                      .finally(() => setBusy(null));
                  }}
                >
                  حذف غیر ‎+۹۸
                </Button>
              )}
              {isSuper && deadCount > 0 && (
                <Button size="sm" variant="danger" onClick={() => setConfirm({ kind: "cleanup" })}>
                  حذف {faNum(deadCount)} اکانت خراب
                </Button>
              )}
            </div>
          )}

          <StaleChip stale={stale} updatedAt={updatedAt} onRetry={() => void reload()} />
          {error && !data && (
            <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
              {error}
            </Notice>
          )}
          {loading && !data && <ListSkeleton rows={6} />}
          {data && !accounts.length && (
            <Empty
              title={search || filter !== "all" || status ? "نتیجه‌ای نیست" : "اکانتی نیست"}
              hint={search || filter !== "all" || status ? "عبارت یا فیلتر را عوض کنید." : "از تب «افزودن» سشن‌ها را وارد کنید."}
              action={!search && filter === "all" && !status ? <Button size="sm" onClick={() => setParam({ tab: "add" })}>افزودن اکانت</Button> : undefined}
            />
          )}
          {!!accounts.length && (
            <div>
              <SectionTitle
                action={
                  selecting ? (
                    <button type="button" className="text-[12px] font-medium text-[var(--accent)]" onClick={() => setSelected(new Set(accounts.map((a) => a.id)))}>
                      انتخاب همه نمایش‌داده‌شده‌ها
                    </button>
                  ) : undefined
                }
              >
                {faNum(data?.total ?? accounts.length)} اکانت
              </SectionTitle>
              <Card>
                {accounts.map((account, i) => (
                  <div key={account.id} className={`flex items-stretch ${i > 0 ? "border-t border-[var(--line)]" : ""}`} style={{ contentVisibility: "auto", containIntrinsicSize: "0 96px" }}>
                    {selecting && (
                      <label className="flex items-center ps-4">
                        <input type="checkbox" aria-label="انتخاب اکانت" checked={selected.has(account.id)} onChange={() => toggle(account.id)} className="h-5 w-5 accent-[var(--accent)]" />
                      </label>
                    )}
                    <button
                      type="button"
                      onClick={() => (selecting ? toggle(account.id) : setDetailId(account.id))}
                      className="press flex min-w-0 flex-1 items-start justify-between gap-3 px-4 py-3 text-right"
                    >
                      <div className="flex min-w-0 gap-3">
                        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-dim)] text-sm font-semibold text-[var(--accent)]">
                          {(title(account).replace(/^[+@]/, "").trim()[0] || "A").toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium" dir="auto">
                            {title(account)}
                          </div>
                          <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-[var(--muted)]">
                            <UsageChip label="ادد ۲۴س" used={account.usage.adds24h} cap={limits?.addsPer24h} />
                            <span>·</span>
                            <UsageChip label="دعوت ۲۴س" used={account.usage.invites24h} cap={limits?.invitesPer24h} />
                            <span>·</span>
                            <UsageChip label="ساعت" used={account.usage.invites1h} cap={limits?.invitesPerHour} />
                            <span>·</span>
                            <UsageChip label="عضویت" used={account.usage.joins24h} cap={limits?.joinsPer24h} />
                          </div>
                          <div className="mt-1 text-[11px]">
                            <span className={account.availability === "ready" ? "text-[var(--ok)]" : "text-[var(--warn)]"}>{AVAIL_FA[account.availability]}</span>
                            {account.freesAt && <span className="text-[var(--muted)]"> · آزاد {relativeTime(account.freesAt)}</span>}
                            {account.busy && <span className="text-[var(--info)]"> · در حال کار</span>}
                          </div>
                          {account.statusReason && account.status !== "ACTIVE" && (
                            <div className="mt-1 line-clamp-2 text-[11px] text-[var(--warn)]" dir="auto">
                              {faText(account.statusReason)}
                            </div>
                          )}
                        </div>
                      </div>
                      <Badge tone={account.status}>{account.status}</Badge>
                    </button>
                  </div>
                ))}
              </Card>
            </div>
          )}
          {nextCursor && (
            <Button variant="ghost" className="w-full" loading={busy === "more"} onClick={() => void loadMore()}>
              موارد بیشتر
            </Button>
          )}

          {selecting && selected.size > 0 && (
            <StickyBar>
              <div className="grid grid-cols-3 gap-2 rounded-3xl bg-[var(--surface-2)] p-2">
                <Button size="sm" variant="soft" loading={busy === "bulk-health"} onClick={() => void bulk("health")}>
                  بررسی ({faNum(selected.size)})
                </Button>
                <Button size="sm" variant="ghost" loading={busy === "bulk-enable"} onClick={() => void bulk("enable")}>
                  روشن
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirm({ kind: "bulk-disable" })}>
                  خاموش
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setBulkLabel("")}>
                  برچسب
                </Button>
                {isSuper && (
                  <Button size="sm" variant="danger" className="col-span-2" onClick={() => setConfirm({ kind: "bulk-delete" })}>
                    حذف
                  </Button>
                )}
              </div>
            </StickyBar>
          )}
        </>
      )}

      <AccountSheet
        id={detailId}
        isSuper={isSuper}
        onClose={() => setDetailId(null)}
        onChanged={refreshAll}
        onDelete={(id) => {
          setDetailId(null);
          setConfirm({ kind: "delete", id });
        }}
      />

      <Sheet open={bulkLabel !== null} title="برچسب اکانت‌ها" subtitle={`${faNum(selected.size)} اکانت انتخاب شده · خالی = حذف برچسب`} onClose={() => setBulkLabel(null)}>
        <div className="space-y-3 px-1">
          <Input aria-label="برچسب" value={bulkLabel ?? ""} onChange={(e) => setBulkLabel(e.target.value)} maxLength={100} placeholder="مثلاً خرید آبان" />
          <Button className="w-full" loading={busy === "bulk-label"} onClick={() => void bulk("label", bulkLabel?.trim() || null)}>
            ذخیره برچسب
          </Button>
        </div>
      </Sheet>

      <Dialog
        open={countryPlan !== null}
        title="حذف اکانت‌های غیر ‎+۹۸"
        text={
          countryPlan ? (
            <div className="space-y-2">
              <div>
                {faNum(countryPlan.foreign)} اکانت با شماره غیر ‎+۹۸ حذف می‌شود. {faNum(countryPlan.keep)} اکانت ‎+۹۸ می‌ماند.
              </div>
              {countryPlan.unknown > 0 && (
                <label className="flex items-start gap-2 text-[13px]">
                  <input type="checkbox" checked={includeUnknown} onChange={(e) => setIncludeUnknown(e.target.checked)} className="mt-1 h-4 w-4 accent-[var(--accent)]" />
                  <span>
                    {faNum(countryPlan.unknown)} اکانت هنوز شماره ندارند (بررسی نشده‌اند). آن‌ها هم حذف شوند؟
                  </span>
                </label>
              )}
              <div className="text-[12px]">اکانت‌هایی که الان در حال کار یا وصل به سفارش جاری هستند نگه داشته می‌شوند. اکانت حذف‌شده با وارد کردن دوباره همان سشن برمی‌گردد.</div>
            </div>
          ) : (
            ""
          )
        }
        confirmLabel={countryPlan ? `حذف ${faNum(countryPlan.foreign + (includeUnknown ? countryPlan.unknown : 0))} اکانت` : "حذف"}
        danger
        busy={busy === "country"}
        onClose={() => setCountryPlan(null)}
        onConfirm={() =>
          void run(
            "country",
            () =>
              api<{ deleted: number; skipped: number }>("/api/accounts/delete-by-country", {
                method: "POST",
                body: { keepCountryCode: "98", includeUnknown },
                timeoutMs: 120_000,
              }),
            (r) => `${faNum(r.deleted)} اکانت حذف شد${r.skipped ? ` · ${faNum(r.skipped)} اکانت مشغول یا در سفارش جاری بود و ماند` : ""}`,
          ).then((r) => r !== null && setCountryPlan(null))
        }
      />
      <Dialog
        open={confirm?.kind === "delete"}
        title="حذف اکانت؟"
        text="اکانت از استخر برداشته می‌شود و دیگر در سفارش‌ها استفاده نمی‌شود. اگر بعداً همان سشن را دوباره وارد کنید، با همان سابقه سهمیه برمی‌گردد."
        confirmLabel="حذف"
        danger
        busy={busy === "delete"}
        onClose={() => setConfirm(null)}
        onConfirm={() =>
          confirm?.id &&
          void run("delete", () => api(`/api/accounts/${confirm.id}`, { method: "DELETE" }), () => "اکانت حذف شد").then((r) => r !== null && setConfirm(null))
        }
      />
      <Dialog
        open={confirm?.kind === "cleanup"}
        title={`حذف ${faNum(deadCount)} اکانت خراب؟`}
        text="اکانت‌های «سشن خراب» و «بن» از استخر برداشته می‌شوند. اکانت‌هایی که الان در حال کار هستند نگه داشته می‌شوند."
        confirmLabel="حذف همه"
        danger
        busy={busy === "cleanup"}
        onClose={() => setConfirm(null)}
        onConfirm={() =>
          void run(
            "cleanup",
            () => api<{ deleted: number; skipped: unknown[] }>("/api/accounts/cleanup", { method: "POST", body: {} }),
            (r) => `${faNum(r.deleted)} اکانت حذف شد${r.skipped.length ? ` · ${faNum(r.skipped.length)} مشغول بود` : ""}`,
          ).then((r) => r !== null && setConfirm(null))
        }
      />
      <Dialog
        open={confirm?.kind === "bulk-delete"}
        title={`حذف ${faNum(selected.size)} اکانت؟`}
        text="اکانت‌هایی که در حال کار یا وصل به سفارش جاری هستند حذف نمی‌شوند."
        confirmLabel="حذف"
        danger
        busy={busy === "bulk-delete"}
        onClose={() => setConfirm(null)}
        onConfirm={() => void bulk("delete")}
      />
      <Dialog
        open={confirm?.kind === "bulk-disable"}
        title={`خاموش کردن ${faNum(selected.size)} اکانت؟`}
        text="این اکانت‌ها تا وقتی روشن نشوند در هیچ سفارشی استفاده نمی‌شوند."
        confirmLabel="خاموش کن"
        busy={busy === "bulk-disable"}
        onClose={() => setConfirm(null)}
        onConfirm={() => void bulk("disable")}
      />
    </div>
  );
}

type AccountDetail = {
  account: Account & { dcId: number | null };
  recent: Array<{ status: string; errorCode: string | null; createdAt: string; orderId: string; target: { value: string; kind: string } }>;
  orders: Array<{ orderId: string; inviteCount: number; addCount: number; joinedAt: string | null; leftAt: string | null; skipReason: string | null; order: { title: string | null; groupTitle: string | null; status: string } }>;
  limits: Limits;
};

function AccountSheet({ id, isSuper, onClose, onChanged, onDelete }: { id: string | null; isSuper: boolean; onClose: () => void; onChanged: () => void; onDelete: (id: string) => void }) {
  // Live while open: usage, "frees at" and the current order refresh every 10 s
  const { data } = useApi<AccountDetail>(id ? `/api/accounts/${id}` : null, { refreshMs: 10_000 });
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const a = data?.account;
  useEffect(() => {
    if (a && a.id === id) setLabel(a.label || "");
    // only when another account opens — not on every refresh
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a?.id, id]);

  async function act(key: string, fn: () => Promise<unknown>, ok: string, close = true) {
    setBusy(key);
    try {
      await fn();
      toast(ok);
      onChanged();
      if (close) onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
    } finally {
      setBusy(null);
    }
  }

  const l = data?.limits;
  return (
    <Sheet
      open={Boolean(id)}
      title={a ? title(a) : "…"}
      subtitle={
        a
          ? [statusLabel[a.status] || a.status, a.lastHealthAt ? `آخرین بررسی ${relativeTime(a.lastHealthAt)}` : "هنوز بررسی نشده", a.lastUsedAt ? `آخرین استفاده ${relativeTime(a.lastUsedAt)}` : null]
              .filter(Boolean)
              .join(" · ")
          : undefined
      }
      onClose={onClose}
    >
      {!a && <ListSkeleton rows={2} />}
      {a && (
        <div className="space-y-3">
          {a.statusReason && (
            <div className="rounded-2xl bg-[var(--surface)] px-3 py-2.5 text-[12px] leading-5 text-[var(--warn)]" dir="auto">
              {faText(a.statusReason)}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 rounded-2xl bg-[var(--surface)] p-3 text-[12px] leading-6">
            <div>
              ادد ۲۴ ساعت: {faNum(a.usage?.adds24h ?? 0)}/{faNum(l?.addsPer24h ?? 0)}
            </div>
            <div>
              دعوت ۲۴ ساعت: {faNum(a.usage?.invites24h ?? 0)}/{faNum(l?.invitesPer24h ?? 0)}
            </div>
            <div>
              دعوت ساعت: {faNum(a.usage?.invites1h ?? 0)}/{faNum(l?.invitesPerHour ?? 0)}
            </div>
            <div>
              عضویت ۲۴ ساعت: {faNum(a.usage?.joins24h ?? 0)}/{faNum(l?.joinsPer24h ?? 0)}
            </div>
            <div>
              شماره ۲۴ ساعت: {faNum(a.usage?.contacts24h ?? 0)}/{faNum(l?.contactsPer24h ?? 0)}
            </div>
            <div>
              موفق / ناموفق: {faNum(a.successCount)} / {faNum(a.failCount)}
            </div>
            <div className="col-span-2 text-[var(--muted)]">
              {a.busy ? "الان در حال کار است" : AVAIL_FA[a.availability ?? "ready"]}
              {a.freesAt ? ` · آزاد ${dateTime(a.freesAt)} (${relativeTime(a.freesAt)})` : ""}
              {a.contactsBlockedUntil && new Date(a.contactsBlockedUntil).getTime() > Date.now() ? ` · افزودن شماره تا ${dateTime(a.contactsBlockedUntil)} بسته است` : ""}
            </div>
          </div>
          {!!data?.orders.length && (
            <div className="rounded-2xl bg-[var(--surface)] p-3 text-[12px] leading-6">
              <div className="mb-1 text-[var(--muted)]">سفارش‌های جاری</div>
              {data.orders.map((o) => (
                <div key={o.orderId} className="truncate">
                  {o.order.title || o.order.groupTitle || o.orderId.slice(0, 8)} — {faNum(o.addCount)} ادد{o.joinedAt && !o.leftAt ? " · در گروه" : ""}
                  {o.skipReason ? ` · ${reasonText(o.skipReason)}` : ""}
                </div>
              ))}
            </div>
          )}
          {!!data?.recent.length && (
            <div className="rounded-2xl bg-[var(--surface)] p-3 text-[12px] leading-6">
              <div className="mb-1 text-[var(--muted)]">آخرین نتیجه‌ها</div>
              {data.recent.slice(0, 8).map((r, i) => (
                <div key={i} className="flex justify-between gap-2">
                  <span className="truncate" dir="ltr">
                    {r.target.kind === "USERNAME" ? `@${r.target.value}` : r.target.value}
                  </span>
                  <span className="shrink-0 text-[var(--muted)]">
                    {statusLabel[r.status] || r.status} · {relativeTime(r.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <Input aria-label="نام دلخواه" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="نام دلخواه" maxLength={100} />
            <Button
              variant="ghost"
              className="shrink-0"
              disabled={label === (a.label || "")}
              loading={busy === "label"}
              onClick={() => void act("label", () => api(`/api/accounts/${a.id}`, { method: "PATCH", body: { label } }), "نام ذخیره شد", false)}
            >
              ذخیره
            </Button>
          </div>
          <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
            <SheetAction
              disabled={!!busy}
              onClick={() => void act("health", () => api(`/api/accounts/${a.id}/health`, { method: "POST", timeoutMs: 70_000 }), "اتصال این اکانت سالم است ✅", false)}
              hint="اتصال سشن از طریق پروکسی بررسی می‌شود"
            >
              {busy === "health" ? "در حال بررسی…" : "تست اتصال"}
            </SheetAction>
            <SheetAction
              disabled={!!busy}
              onClick={() =>
                void act(
                  "toggle",
                  () => api(`/api/accounts/${a.id}`, { method: "PATCH", body: { status: a.status === "DISABLED" ? "ACTIVE" : "DISABLED" } }),
                  a.status === "DISABLED" ? "اکانت روشن شد" : "اکانت خاموش شد",
                )
              }
              hint={a.status === "DISABLED" ? undefined : "در سفارش‌ها استفاده نمی‌شود"}
            >
              {a.status === "DISABLED" ? "روشن کردن" : "خاموش کردن"}
            </SheetAction>
            {(a.status === "FLOOD_WAIT" || a.status === "COOLING") && (
              <SheetAction
                disabled={!!busy}
                onClick={() => void act("reset", () => api(`/api/accounts/${a.id}`, { method: "PATCH", body: { status: "ACTIVE" } }), "استراحت اکانت لغو شد")}
                hint="اگر مطمئن هستید محدودیت برداشته شده"
              >
                پایان استراحت
              </SheetAction>
            )}
            {isSuper && (
              <SheetAction danger disabled={!!busy} onClick={() => onDelete(a.id)}>
                حذف اکانت
              </SheetAction>
            )}
          </div>
        </div>
      )}
    </Sheet>
  );
}

function AddAccounts({ onDone }: { onDone: () => void }) {
  const [phone, setPhone] = useState("");
  const [session, setSession] = useState("");
  const [importText, setImportText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [failed, setFailed] = useState<Array<{ line: number; reason: string }>>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  async function addOne() {
    setBusy("add");
    try {
      await api("/api/accounts", { method: "POST", body: { phone: phone.trim() || undefined, sessionString: session.trim() } });
      toast("اکانت اضافه شد؛ بررسی اتصال در پس‌زمینه شروع شد");
      setPhone("");
      setSession("");
      invalidate("/api/accounts");
      onDone();
    } catch (e) {
      toast(e instanceof Error ? e.message : "اضافه نشد", "danger");
    } finally {
      setBusy(null);
    }
  }

  /** Lines that failed stay in the box (with their reasons); the rest is gone */
  function keepFailed(text: string, errors: Array<{ line: number; reason: string }>) {
    const lines = text.split(/\r?\n/);
    const bad = new Set(errors.map((e) => e.line));
    const rest = lines.filter((_, i) => bad.has(i + 1));
    setImportText(rest.join("\n"));
    setFailed(errors.map((e, i) => ({ line: i + 1, reason: e.reason })));
  }

  async function bulkImport() {
    const text = importText;
    setBusy("import");
    setFailed([]);
    try {
      let res = await api<ImportResult | { jobId: string; total: number }>("/api/accounts/import-text", { method: "POST", body: { text }, timeoutMs: 180_000 });
      if ("jobId" in res) {
        // Big import: the server works in the background, follow its progress
        setProgress({ done: 0, total: res.total });
        const jobId = res.jobId;
        for (;;) {
          await new Promise((r) => setTimeout(r, 1500));
          const st = await api<{ state: string; done?: number; total?: number; code?: string } & Partial<ImportResult>>(`/api/accounts/import/${jobId}`);
          if (st.state === "running") setProgress({ done: st.done ?? 0, total: st.total ?? 0 });
          else if (st.state === "failed") throw new ApiError(st.code === "IMPORT_BUSY" ? "یک ایمپورت دیگر در حال انجام است" : "ایمپورت ناموفق بود", 500, st.code);
          else {
            res = st as ImportResult;
            break;
          }
        }
      }
      const r = res as ImportResult;
      toast(
        [
          `${faNum(r.imported)} اکانت اضافه شد`,
          r.restored ? `${faNum(r.restored)} اکانت حذف‌شده برگشت` : "",
          r.duplicates ? `${faNum(r.duplicates)} تکراری` : "",
          r.invalid ? `${faNum(r.invalid)} نامعتبر` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        r.invalid ? "warn" : "ok",
      );
      invalidate("/api/accounts");
      invalidate("/api/dashboard");
      if (r.invalid) keepFailed(text, r.errors);
      else {
        setImportText("");
        onDone();
      }
    } catch (e) {
      const err = e instanceof ApiError ? e : null;
      if (err?.details?.errors?.length) keepFailed(text, err.details.errors);
      toast(err?.message ?? "ایمپورت ناموفق بود", "danger");
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    const text = await readImportFile(file);
    setImportText((t) => (t ? `${t.trimEnd()}\n${text}` : text));
    if (fileRef.current) fileRef.current.value = "";
  }

  const importLines = importText.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).length;

  return (
    <>
      <Card className="space-y-4 p-4">
        <div className="text-sm font-semibold">افزودن یک اکانت</div>
        <Field label="Session string" htmlFor="session" hint="سشن GramJS، Telethon یا Pyrogram">
          <TextArea id="session" rows={3} value={session} onChange={(e) => setSession(e.target.value)} dir="ltr" autoCapitalize="none" autoCorrect="off" spellCheck={false} className="font-mono text-[12px]" />
        </Field>
        <Field label="شماره (اختیاری)" htmlFor="phone" hint="بعد از اولین اتصال خودکار پر می‌شود">
          <Input id="phone" value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" placeholder="+98912..." inputMode="tel" />
        </Field>
        <Button disabled={session.trim().length < 10} loading={busy === "add"} className="w-full" onClick={() => void addOne()}>
          افزودن اکانت
        </Button>
      </Card>
      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm font-semibold">ایمپورت گروهی</div>
          <button type="button" onClick={() => fileRef.current?.click()} className="press rounded-full bg-[var(--surface-2)] px-3 py-1 text-[12px] font-medium">
            از فایل
          </button>
          <input ref={fileRef} type="file" accept=".txt,.csv,.json,text/plain,application/json" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
        </div>
        <p className="text-[12px] leading-5 text-[var(--muted)]">
          هر خط یکی از این شکل‌ها: <span dir="ltr">session</span> یا <span dir="ltr">phone|session</span> یا <span dir="ltr">name|phone|session</span> یا یک JSON (با{" "}
          <span dir="ltr">app_id</span>، <span dir="ltr">app_hash</span>، <span dir="ltr">device</span>…). فایل JSON هم پذیرفته می‌شود. تا {faNum(10000)} ردیف در هر بار؛ تکراری‌ها خودکار
          رد می‌شوند و ردیف‌های خطادار در همین کادر می‌مانند.
        </p>
        <TextArea
          rows={6}
          aria-label="سشن‌ها"
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          dir="ltr"
          placeholder="+98912...|1BVtsO..."
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="font-mono text-[12px]"
        />
        {!!failed.length && (
          <div className="max-h-40 overflow-y-auto rounded-2xl bg-[var(--surface-2)] p-3 text-[12px] leading-6 text-[var(--warn)]">
            <div className="mb-1 font-medium">این ردیف‌ها وارد نشدند (در کادر بالا مانده‌اند):</div>
            {failed.slice(0, 50).map((f) => (
              <div key={f.line}>
                خط {faNum(f.line)}: {f.reason}
              </div>
            ))}
          </div>
        )}
        {progress && (
          <div className="text-[12px] text-[var(--muted)]">
            در حال ایمپورت: {faNum(progress.done)} از {faNum(progress.total)}
          </div>
        )}
        <Button disabled={!importLines} loading={busy === "import"} className="w-full" onClick={() => void bulkImport()}>
          {importLines ? `ایمپورت ${faNum(importLines)} خط` : "ایمپورت"}
        </Button>
      </Card>
    </>
  );
}

export default function AccountsPage() {
  return (
    <Suspense fallback={<div className="pt-3"><ListSkeleton rows={6} /></div>}>
      <AccountsInner />
    </Suspense>
  );
}
