"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import {
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  faNum,
  Field,
  FilterChips,
  Input,
  ListSkeleton,
  Notice,
  SectionTitle,
  Segmented,
  Sheet,
  SheetAction,
  statusLabel,
  TextArea,
} from "@/components/Shell";
import { toast } from "@/components/Toast";
import { relativeTime } from "@/lib/format";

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
  invitesToday: number;
  invitesHour: number;
  usage?: { invites1h: number; invites24h: number; adds24h: number; joins24h: number };
  lastUsedAt: string | null;
  lastHealthAt: string | null;
  successCount: number;
  failCount: number;
  createdAt: string;
};

type Limits = { invitesPerHour: number; invitesPer24h: number; addsPer24h: number; joinsPer24h: number };
type AccountsResponse = { accounts: Account[]; stats: Record<string, number>; limits?: Limits };

/** "12/40" with a warning tone once the account is at its limit */
function UsageChip({ label, used, cap }: { label: string; used: number; cap?: number }) {
  const full = cap != null && used >= cap;
  return (
    <span className={full ? "font-medium text-[var(--warn)]" : undefined}>
      {label} {faNum(used)}
      {cap != null ? `/${faNum(cap)}` : ""}
    </span>
  );
}

const STATUS_ORDER = ["ACTIVE", "FLOOD_WAIT", "COOLING", "DISABLED", "DEAD_SESSION", "BANNED"];

function title(a: Account) {
  return a.label || a.phone || (a.username ? `@${a.username}` : a.id.slice(0, 8));
}

function meta(a: Account) {
  const t = title(a);
  return [a.phone && a.phone !== t ? a.phone : null, a.username && `@${a.username}` !== t ? `@${a.username}` : null]
    .filter(Boolean)
    .join(" · ");
}

function restUntil(a: Account) {
  const now = Date.now();
  const until = [a.floodWaitUntil, a.coolingUntil]
    .filter(Boolean)
    .map((d) => new Date(d as string).getTime())
    .filter((t) => t > now);
  return until.length ? new Date(Math.max(...until)) : null;
}

export default function AccountsPage() {
  const [tab, setTab] = useState<"list" | "add">("list");
  const [status, setStatus] = useState("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [booted, setBooted] = useState(false);
  const [sheet, setSheet] = useState<Account | null>(null);
  const [labelDraft, setLabelDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Account | null>(null);
  const [askCleanup, setAskCleanup] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  // add form
  const [phone, setPhone] = useState("");
  const [session, setSession] = useState("");
  const [importText, setImportText] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const fromUrl = q.get("status");
    if (fromUrl) setStatus(fromUrl);
    if (q.get("tab") === "add") setTab("add");
    setBooted(true);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 280);
    return () => clearTimeout(timer);
  }, [query]);

  const params = new URLSearchParams();
  if (status !== "all") params.set("status", status);
  if (search) params.set("search", search);
  const qs = params.toString();
  const { data, error, loading, reload } = useApi<AccountsResponse>(booted ? `/api/accounts${qs ? `?${qs}` : ""}` : null, {
    refreshMs: 30_000,
  });
  const accounts = data?.accounts || [];
  const stats = data?.stats || {};
  const limits = data?.limits;
  const total = Object.values(stats).reduce((a, b) => a + b, 0);
  const deadCount = (stats.DEAD_SESSION || 0) + (stats.BANNED || 0);

  const chips = useMemo(() => {
    const list = [
      { id: "all", label: "همه", count: total },
      ...STATUS_ORDER.filter((key) => stats[key]).map((key) => ({ id: key, label: statusLabel[key] || key, count: stats[key] })),
    ];
    if (status !== "all" && !list.some((c) => c.id === status)) list.push({ id: status, label: statusLabel[status] || status, count: 0 });
    return list;
  }, [stats, status, total]);

  function refreshAll() {
    invalidate("/api/accounts");
    invalidate("/api/dashboard");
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

  async function addOne() {
    const r = await run(
      "add",
      () =>
        api<{ imported: number }>("/api/accounts", {
          method: "POST",
          body: { phone: phone.trim() || undefined, sessionString: session.trim() },
        }),
      () => "اکانت اضافه شد؛ بررسی اتصال در پس‌زمینه شروع شد",
    );
    if (r) {
      setPhone("");
      setSession("");
      setTab("list");
    }
  }

  async function bulkImport() {
    const r = await run(
      "import",
      () =>
        api<{ imported: number; duplicates: number; invalid: number; errors: Array<{ line: number; reason: string }> }>(
          "/api/accounts/import-text",
          { method: "POST", body: { text: importText } },
        ),
      (res) =>
        [
          `${faNum(res.imported)} اکانت اضافه شد`,
          res.duplicates ? `${faNum(res.duplicates)} تکراری` : "",
          res.invalid ? `${faNum(res.invalid)} نامعتبر (خط ${res.errors.map((e) => faNum(e.line)).slice(0, 5).join("، ")})` : "",
        ]
          .filter(Boolean)
          .join(" · "),
    );
    if (r && r.invalid && !r.imported) return;
    if (r) {
      setImportText("");
      setTab("list");
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    const text = await file.text();
    setImportText((t) => (t ? `${t.trimEnd()}\n${text}` : text));
    if (fileRef.current) fileRef.current.value = "";
  }

  async function health(account: Account) {
    setBusy("health");
    try {
      await api(`/api/accounts/${account.id}/health`, { method: "POST", timeoutMs: 60_000 });
      toast("اتصال این اکانت سالم است ✅");
      setSheet(null);
    } catch (e) {
      toast(e instanceof Error ? e.message : "تست اتصال ناموفق بود", "danger");
    } finally {
      setBusy(null);
      refreshAll();
    }
  }

  const importLines = importText.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).length;

  return (
    <div className="space-y-3 pt-3">
      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          { id: "list", label: `لیست${total ? ` (${faNum(total)})` : ""}` },
          { id: "add", label: "افزودن" },
        ]}
      />

      {tab === "add" && (
        <>
          <Card className="space-y-4 p-4">
            <div className="text-sm font-semibold">افزودن یک اکانت</div>
            <Field label="Session string" htmlFor="session" hint="سشن teleproto / GramJS (StringSession)">
              <TextArea
                id="session"
                rows={3}
                value={session}
                onChange={(e) => setSession(e.target.value)}
                dir="ltr"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono text-[12px]"
              />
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
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="press rounded-full bg-[var(--surface-2)] px-3 py-1 text-[12px] font-medium"
              >
                از فایل
              </button>
              <input ref={fileRef} type="file" accept=".txt,.csv,.json,text/plain,application/json" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
            </div>
            <p className="text-[12px] leading-5 text-[var(--muted)]">
              هر خط یکی از این شکل‌ها: <span dir="ltr">session</span> یا <span dir="ltr">phone|session</span> یا{" "}
              <span dir="ltr">name|phone|session</span> یا یک JSON در هر خط (با <span dir="ltr">app_id</span>،{" "}
              <span dir="ltr">app_hash</span>، <span dir="ltr">device</span>…). سشن GramJS، Telethon و Pyrogram پذیرفته
              می‌شود؛ سشن‌های تکراری و نامعتبر خودکار رد می‌شوند.
            </p>
            <TextArea
              rows={6}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              dir="ltr"
              placeholder="+98912...|1BVtsO..."
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono text-[12px]"
            />
            <Button disabled={!importLines} loading={busy === "import"} className="w-full" onClick={() => void bulkImport()}>
              {importLines ? `ایمپورت ${faNum(importLines)} خط` : "ایمپورت"}
            </Button>
          </Card>
        </>
      )}

      {tab === "list" && (
        <>
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="جستجو نام، شماره یا یوزرنیم"
            enterKeyHint="search"
          />
          <FilterChips value={status} onChange={setStatus} options={chips} />

          {total > 0 && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                loading={busy === "health-all"}
                onClick={() =>
                  void run(
                    "health-all",
                    () => api<{ queued: number }>("/api/accounts/health-all", { method: "POST", body: {} }),
                    (r) => `بررسی ${faNum(r.queued)} اکانت در پس‌زمینه شروع شد`,
                  )
                }
              >
                بررسی همه
              </Button>
              {deadCount > 0 && (
                <Button size="sm" variant="danger" onClick={() => setAskCleanup(true)}>
                  حذف {faNum(deadCount)} اکانت مرده/بن
                </Button>
              )}
            </div>
          )}

          {error && !data && (
            <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
              {error}
            </Notice>
          )}
          {(loading || !booted) && !data && <ListSkeleton rows={5} />}
          {data && !accounts.length && (
            <Empty
              title={search || status !== "all" ? "نتیجه‌ای نیست" : "اکانتی نیست"}
              hint={search || status !== "all" ? "عبارت یا فیلتر را عوض کنید." : "از تب «افزودن» سشن‌ها را وارد کنید."}
              action={
                !search && status === "all" ? (
                  <Button size="sm" onClick={() => setTab("add")}>
                    افزودن اکانت
                  </Button>
                ) : undefined
              }
            />
          )}
          {!!accounts.length && (
            <div>
              <SectionTitle>{faNum(accounts.length)} اکانت</SectionTitle>
              <Card>
                {accounts.map((account, i) => {
                  const rest = restUntil(account);
                  return (
                    <button
                      key={account.id}
                      type="button"
                      onClick={() => {
                        setSheet(account);
                        setLabelDraft(account.label || "");
                      }}
                      className={`press flex w-full items-start justify-between gap-3 px-4 py-3 text-right ${
                        i > 0 ? "border-t border-[var(--line)]" : ""
                      }`}
                    >
                      <div className="flex min-w-0 gap-3">
                        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-dim)] text-sm font-semibold text-[var(--accent)]">
                          {(title(account).replace(/^[+@]/, "").trim()[0] || "A").toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium" dir="auto">
                            {title(account)}
                          </div>
                          {!!meta(account) && (
                            <div className="truncate text-[12px] text-[var(--muted)]" dir="ltr">
                              {meta(account)}
                            </div>
                          )}
                          <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-[var(--muted)]">
                            <UsageChip label="ادد ۲۴س" used={account.usage?.adds24h ?? 0} cap={limits?.addsPer24h} />
                            <span>·</span>
                            <UsageChip label="دعوت ۲۴س" used={account.usage?.invites24h ?? account.invitesToday} cap={limits?.invitesPer24h} />
                            <span>·</span>
                            <UsageChip label="ساعت" used={account.usage?.invites1h ?? account.invitesHour} cap={limits?.invitesPerHour} />
                            <span>·</span>
                            <UsageChip label="عضویت" used={account.usage?.joins24h ?? 0} cap={limits?.joinsPer24h} />
                          </div>
                          {rest && <div className="mt-1 text-[11px] text-[var(--warn)]">استراحت تا {relativeTime(rest)}</div>}
                          {!rest && account.statusReason && account.status !== "ACTIVE" && (
                            <div className="mt-1 line-clamp-2 text-[11px] text-[var(--warn)]" dir="auto">
                              {account.statusReason}
                            </div>
                          )}
                        </div>
                      </div>
                      <Badge tone={account.status}>{account.status}</Badge>
                    </button>
                  );
                })}
              </Card>
            </div>
          )}
        </>
      )}

      <Sheet
        open={!!sheet}
        title={sheet ? title(sheet) : ""}
        subtitle={
          sheet
            ? [
                statusLabel[sheet.status] || sheet.status,
                sheet.lastHealthAt ? `آخرین بررسی ${relativeTime(sheet.lastHealthAt)}` : "هنوز بررسی نشده",
                sheet.lastUsedAt ? `آخرین استفاده ${relativeTime(sheet.lastUsedAt)}` : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined
        }
        onClose={() => setSheet(null)}
      >
        {sheet && (
          <div className="space-y-3">
            {sheet.statusReason && (
              <div className="rounded-2xl bg-[var(--surface)] px-3 py-2.5 text-[12px] leading-5 text-[var(--warn)]" dir="auto">
                {sheet.statusReason}
              </div>
            )}
            <div className="flex gap-2">
              <Input value={labelDraft} onChange={(e) => setLabelDraft(e.target.value)} placeholder="نام دلخواه" maxLength={100} />
              <Button
                variant="ghost"
                className="shrink-0"
                disabled={labelDraft === (sheet.label || "")}
                loading={busy === "label"}
                onClick={() =>
                  void run(
                    "label",
                    () => api(`/api/accounts/${sheet.id}`, { method: "PATCH", body: { label: labelDraft } }),
                    () => "نام ذخیره شد",
                  ).then((r) => r && setSheet(null))
                }
              >
                ذخیره
              </Button>
            </div>
            <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
              <SheetAction disabled={!!busy} onClick={() => void health(sheet)} hint="اتصال سشن از طریق پروکسی بررسی می‌شود">
                {busy === "health" ? "در حال بررسی…" : "تست اتصال"}
              </SheetAction>
              <SheetAction
                disabled={!!busy}
                onClick={() =>
                  void run(
                    "toggle",
                    () =>
                      api(`/api/accounts/${sheet.id}`, {
                        method: "PATCH",
                        body: { status: sheet.status === "DISABLED" ? "ACTIVE" : "DISABLED" },
                      }),
                    () => (sheet.status === "DISABLED" ? "اکانت روشن شد" : "اکانت خاموش شد"),
                  ).then((r) => r && setSheet(null))
                }
                hint={sheet.status === "DISABLED" ? undefined : "در سفارش‌ها استفاده نمی‌شود"}
              >
                {sheet.status === "DISABLED" ? "روشن کردن" : "خاموش کردن"}
              </SheetAction>
              {(sheet.status === "FLOOD_WAIT" || sheet.status === "COOLING") && (
                <SheetAction
                  disabled={!!busy}
                  onClick={() =>
                    void run(
                      "reset",
                      () => api(`/api/accounts/${sheet.id}`, { method: "PATCH", body: { status: "ACTIVE" } }),
                      () => "استراحت اکانت لغو شد",
                    ).then((r) => r && setSheet(null))
                  }
                  hint="اگر مطمئن هستید محدودیت برداشته شده"
                >
                  پایان استراحت
                </SheetAction>
              )}
              <SheetAction
                danger
                disabled={!!busy}
                onClick={() => {
                  setPendingDelete(sheet);
                  setSheet(null);
                }}
              >
                حذف اکانت
              </SheetAction>
            </div>
          </div>
        )}
      </Sheet>

      <Dialog
        open={!!pendingDelete}
        title="حذف اکانت؟"
        text="سشن از استخر پاک می‌شود و دیگر در سفارش‌ها استفاده نمی‌شود. آمار سفارش‌های قبلی دست‌نخورده می‌ماند."
        confirmLabel="حذف"
        danger
        busy={busy === "delete"}
        onClose={() => setPendingDelete(null)}
        onConfirm={() =>
          pendingDelete &&
          void run("delete", () => api(`/api/accounts/${pendingDelete.id}`, { method: "DELETE" }), () => "اکانت حذف شد").then(() =>
            setPendingDelete(null),
          )
        }
      />
      <Dialog
        open={askCleanup}
        title={`حذف ${faNum(deadCount)} اکانت؟`}
        text="همه اکانت‌های «سشن مرده» و «بن» برای همیشه از استخر حذف می‌شوند."
        confirmLabel="حذف همه"
        danger
        busy={busy === "cleanup"}
        onClose={() => setAskCleanup(false)}
        onConfirm={() =>
          void run(
            "cleanup",
            () => api<{ deleted: number }>("/api/accounts/cleanup", { method: "POST", body: {} }),
            (r) => `${faNum(r.deleted)} اکانت حذف شد`,
          ).then(() => setAskCleanup(false))
        }
      />
    </div>
  );
}
