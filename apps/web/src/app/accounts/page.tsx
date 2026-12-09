"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import {
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  faNum,
  FilterChips,
  Input,
  Label,
  ListSkeleton,
  Notice,
  SectionTitle,
  Sheet,
  statusLabel,
  TextArea,
} from "@/components/Shell";

function avatarLetter(account: { label: string | null; username: string | null; phone: string | null }) {
  const source = (account.label || account.username || account.phone || "A").replace(/^\+/, "");
  return source.trim().slice(0, 1) || "A";
}

function accountMeta(account: { label: string | null; username: string | null; phone: string | null }) {
  const title = account.label || account.phone || account.username || "";
  return [account.phone && account.phone !== title ? account.phone : null, account.username && account.username !== title ? `@${account.username}` : null]
    .filter(Boolean)
    .join(" ");
}

type Account = {
  id: string;
  phone: string | null;
  label: string | null;
  username: string | null;
  status: string;
  statusReason: string | null;
  invitesToday: number;
  invitesHour: number;
  lastHealthAt: string | null;
  successCount: number;
  failCount: number;
};

export default function AccountsPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [importText, setImportText] = useState("");
  const [phone, setPhone] = useState("");
  const [session, setSession] = useState("");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [booted, setBooted] = useState(false);
  const [tab, setTab] = useState<"list" | "add">("list");
  const [tick, setTick] = useState(0);
  const [sheet, setSheet] = useState<Account | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Account | null>(null);

  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("status");
    if (fromUrl) setStatus(fromUrl);
    setBooted(true);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 280);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!booted) return;
    let cancel = false;
    const params = new URLSearchParams();
    if (status !== "all") params.set("status", status);
    if (search) params.set("search", search);
    const qs = params.toString();
    api<{ accounts: Account[]; stats: Record<string, number> }>(`/api/accounts${qs ? `?${qs}` : ""}`)
      .then((res) => {
        if (cancel) return;
        setAccounts(res.accounts);
        setStats(res.stats);
        setError(null);
      })
      .catch((e) => {
        if (!cancel) setError(e instanceof Error ? e.message : "error");
      })
      .finally(() => {
        if (!cancel) setLoading(false);
      });
    return () => {
      cancel = true;
    };
  }, [booted, status, search, tick]);

  function reload() {
    setTick((n) => n + 1);
  }

  async function addOne() {
    setBusy(true);
    setError(null);
    try {
      await api("/api/accounts", {
        method: "POST",
        body: JSON.stringify({ phone: phone || undefined, sessionString: session }),
      });
      setPhone("");
      setSession("");
      setMessage("اکانت اضافه شد و بررسی اتصال شروع شد");
      setTab("list");
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  async function bulkImport() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ imported: number }>("/api/accounts/import-text", {
        method: "POST",
        body: JSON.stringify({ text: importText }),
      });
      setImportText("");
      setMessage(`${faNum(res.imported)} اکانت ایمپورت شد`);
      setTab("list");
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  async function health(account: Account) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/accounts/${account.id}/health`, { method: "POST" });
      setMessage("اتصال این اکانت سالم است");
      setSheet(null);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "تست اتصال ناموفق بود");
      setSheet(null);
      reload();
    } finally {
      setBusy(false);
    }
  }

  async function toggleDisable(account: Account) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/accounts/${account.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: account.status === "DISABLED" ? "ACTIVE" : "DISABLED" }),
      });
      setMessage(account.status === "DISABLED" ? "اکانت فعال شد" : "اکانت خاموش شد");
      setSheet(null);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    try {
      await api(`/api/accounts/${id}`, { method: "DELETE" });
      setMessage("اکانت حذف شد");
      setPendingDelete(null);
      setSheet(null);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  const chips = [
    { id: "all", label: "همه" },
    ...Object.entries(stats).map(([key, count]) => ({
      id: key,
      label: `${statusLabel[key] || key} ${faNum(count)}`,
    })),
  ];
  if (status !== "all" && !chips.some((chip) => chip.id === status)) {
    chips.push({ id: status, label: statusLabel[status] || status });
  }

  return (
    <div className="space-y-3 pt-3">
      <div className="grid grid-cols-2 rounded-full bg-[var(--surface)] p-1">
        {(["list", "add"] as const).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`press h-10 rounded-full text-sm font-medium ${
              tab === key ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--muted)]"
            }`}
          >
            {key === "list" ? "لیست" : "افزودن"}
          </button>
        ))}
      </div>

      {(message || error) && <Notice tone={error ? "danger" : "ok"}>{error || message}</Notice>}

      {tab === "add" && (
        <>
          <Card className="space-y-3 p-4">
            <div>
              <Label>شماره</Label>
              <Input value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" placeholder="+98912..." inputMode="tel" />
            </div>
            <div>
              <Label>Session string</Label>
              <Input
                value={session}
                onChange={(e) => setSession(e.target.value)}
                dir="ltr"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
            <Button disabled={busy || session.trim().length < 10} className="w-full" onClick={() => void addOne()}>
              افزودن اکانت
            </Button>
          </Card>
          <Card className="space-y-3 p-4">
            <Label>ایمپورت چندخطی</Label>
            <p className="text-[12px] leading-5 text-[var(--muted)]">
              هر خط یکی از این شکل‌ها: سشن، یا شماره|سشن، یا نام|شماره|سشن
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
            />
            <Button disabled={busy || !importText.trim()} className="w-full" onClick={() => void bulkImport()}>
              ایمپورت
            </Button>
          </Card>
        </>
      )}

      {tab === "list" && (
        <>
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="جستجو نام، شماره یا یوزرنیم" />
          <FilterChips value={status} onChange={setStatus} options={chips} />
          {loading && <ListSkeleton rows={5} />}
          {!loading && !accounts.length && (
            <Empty
              title={search || status !== "all" ? "نتیجه‌ای نیست" : "اکانتی نیست"}
              hint={search || status !== "all" ? "عبارت یا فیلتر را عوض کنید" : "از تب افزودن سشن را وارد کنید"}
            />
          )}
          {!loading && !!accounts.length && (
            <div>
              <SectionTitle>{faNum(accounts.length)} اکانت</SectionTitle>
              <Card>
                {accounts.map((account, i) => (
                  <button
                    key={account.id}
                    type="button"
                    onClick={() => setSheet(account)}
                    className={`press flex w-full items-start justify-between gap-3 px-4 py-3 text-right ${
                      i > 0 ? "border-t border-[var(--line)]" : ""
                    }`}
                  >
                    <div className="flex min-w-0 gap-3">
                        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-dim)] text-sm font-semibold text-[var(--accent)]">
                          {avatarLetter(account)}
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium">
                            {account.label || account.phone || (account.username ? `@${account.username}` : account.id.slice(0, 8))}
                          </div>
                          {!!accountMeta(account) && (
                            <div className="truncate text-[12px] text-[var(--muted)]" dir="ltr">
                              {accountMeta(account)}
                            </div>
                          )}
                        <div className="mt-1 text-[11px] text-[var(--muted)]">
                          امروز {faNum(account.invitesToday)} · ساعت {faNum(account.invitesHour)} · موفق{" "}
                          {faNum(account.successCount)}
                        </div>
                        {account.statusReason && (
                          <div className="mt-1 line-clamp-2 text-[11px] text-[var(--warn)]">{account.statusReason}</div>
                        )}
                      </div>
                    </div>
                    <Badge tone={account.status}>{account.status}</Badge>
                  </button>
                ))}
              </Card>
            </div>
          )}
        </>
      )}

      <Sheet
        open={!!sheet}
        title={sheet?.label || sheet?.phone || sheet?.username || "اکانت"}
        onClose={() => setSheet(null)}
      >
        {sheet && (
          <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
            <button
              type="button"
              disabled={busy}
              onClick={() => void health(sheet)}
              className="press h-12 w-full px-4 text-right text-sm disabled:opacity-50"
            >
              تست اتصال
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void toggleDisable(sheet)}
              className="press h-12 w-full border-t border-[var(--line)] px-4 text-right text-sm disabled:opacity-50"
            >
              {sheet.status === "DISABLED" ? "فعال کردن" : "خاموش کردن"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setPendingDelete(sheet);
                setSheet(null);
              }}
              className="press h-12 w-full border-t border-[var(--line)] px-4 text-right text-sm text-[var(--danger)] disabled:opacity-50"
            >
              حذف اکانت
            </button>
          </div>
        )}
      </Sheet>

      <Dialog
        open={!!pendingDelete}
        title="حذف اکانت؟"
        text="سشن از استخر پاک می‌شود. سفارش‌های قبلی این اکانت دست‌نخورده می‌مانند."
        confirmLabel={busy ? "در حال حذف…" : "حذف"}
        danger
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && void remove(pendingDelete.id)}
      />
    </div>
  );
}
