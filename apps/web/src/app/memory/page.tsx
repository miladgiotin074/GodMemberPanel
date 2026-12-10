"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { invalidate, useApi } from "@/hooks/useApi";
import { Button, Card, Dialog, Empty, Field, Input, ListSkeleton, Notice, SectionTitle, Stat, TextArea } from "@/components/Shell";
import { toast } from "@/components/Toast";
import { faNum, relativeTime } from "@/lib/format";

type Stats = {
  groups: Array<{ groupRef: string; n: number; last: string; title: string | null; link: string | null }>;
  targets: Record<string, number>;
  blacklist: number;
};
type BlacklistPage = {
  items: Array<{ key: string; value: string; display: string; note: string | null; createdAt: string }>;
  total: number;
  nextCursor: string | null;
};

export default function MemoryPage() {
  const { admin } = useAuth();
  const isSuper = admin?.role === "SUPER_ADMIN";
  const { data: stats, reload: reloadStats } = useApi<Stats>("/api/memory/stats");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const { data: list, error, loading, reload } = useApi<BlacklistPage>(`/api/memory/blacklist${search ? `?search=${encodeURIComponent(search)}` : ""}`, { keepPrevious: true });
  const [more, setMore] = useState<BlacklistPage["items"]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | { kind: "group"; ref: string; title: string } | { kind: "targets"; result?: "PRIVACY" | "INVALID" } | { kind: "clear" }>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);
  useEffect(() => {
    setMore([]);
    setCursor(undefined);
  }, [search]);

  const items = [...(list?.items ?? []), ...more.filter((m) => !list?.items.some((i) => i.key === m.key))];
  const next = cursor === undefined ? list?.nextCursor : cursor;

  function refresh() {
    invalidate("/api/memory");
    setMore([]);
    setCursor(undefined);
    void reload();
    void reloadStats();
  }

  async function run<T>(key: string, fn: () => Promise<T>, ok: (r: T) => string) {
    setBusy(key);
    try {
      const r = await fn();
      toast(ok(r));
      refresh();
      return r;
    } catch (e) {
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    const text = textRef.current?.value ?? "";
    if (!text.trim()) return;
    const r = await run(
      "add",
      () => api<{ added: number; existing: number; invalid: number }>("/api/memory/blacklist", { method: "POST", body: { text, note: note.trim() || undefined }, timeoutMs: 120_000 }),
      (res) => [`${faNum(res.added)} مورد به لیست سیاه اضافه شد`, res.existing ? `${faNum(res.existing)} از قبل بود` : "", res.invalid ? `${faNum(res.invalid)} نامعتبر` : ""].filter(Boolean).join(" · "),
    );
    if (r && textRef.current) {
      textRef.current.value = "";
      setNote("");
    }
  }

  async function loadMore() {
    if (!next) return;
    const res = await api<BlacklistPage>(`/api/memory/blacklist?cursor=${encodeURIComponent(next)}${search ? `&search=${encodeURIComponent(search)}` : ""}`);
    setMore((prev) => [...prev, ...res.items]);
    setCursor(res.nextCursor);
  }

  return (
    <div className="space-y-4 pt-3">
      <p className="px-1 text-[12px] leading-6 text-[var(--muted)]">
        حافظه فقط باعث <b>رد شدن</b> هدف می‌شود: کسانی که قبلاً به همان گروه اضافه شده‌اند، یا مدتی پیش به خاطر حریم خصوصی یا نامعتبر بودن رد شده‌اند، دوباره امتحان نمی‌شوند. لیست
        سیاه هیچ‌وقت دعوت نمی‌شود.
      </p>

      {stats && (
        <div className="grid grid-cols-3 gap-2">
          <Stat label="لیست سیاه" value={stats.blacklist} />
          <Stat label="حریم خصوصی" value={stats.targets.PRIVACY || 0} tone="warn" />
          <Stat label="نامعتبر" value={stats.targets.INVALID || 0} tone="danger" />
        </div>
      )}

      <div>
        <SectionTitle>افزودن به لیست سیاه</SectionTitle>
        <Card className="space-y-3 p-4">
          <TextArea ref={textRef} rows={5} defaultValue="" placeholder={"@user1\n09121234567"} dir="ltr" autoCapitalize="none" spellCheck={false} aria-label="یوزرنیم‌ها یا شماره‌ها" />
          <Field label="یادداشت (اختیاری)" htmlFor="bl-note">
            <Input id="bl-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="مثلاً درخواست حذف کرده" />
          </Field>
          <Button className="w-full" loading={busy === "add"} onClick={() => void add()}>
            افزودن
          </Button>
        </Card>
      </div>

      <div>
        <SectionTitle
          action={
            isSuper && (list?.total ?? 0) > 0 ? (
              <button type="button" onClick={() => setConfirm({ kind: "clear" })} className="text-[12px] font-medium text-[var(--danger)]">
                خالی کردن لیست
              </button>
            ) : undefined
          }
        >
          لیست سیاه ({faNum(list?.total ?? 0)})
        </SectionTitle>
        <div className="space-y-2">
          <Input type="search" aria-label="جستجو در لیست سیاه" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="جستجو" dir="ltr" />
          {error && !list && <Notice tone="danger">{error}</Notice>}
          {loading && !list && <ListSkeleton rows={3} />}
          {list && !items.length && <Empty title="لیست سیاه خالی است" />}
          {!!items.length && (
            <Card>
              {items.map((item, i) => (
                <div key={item.key} className={`flex items-center justify-between gap-3 px-4 py-2.5 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                  <div className="min-w-0">
                    <div className="truncate text-sm" dir="ltr">
                      {item.display}
                    </div>
                    <div className="truncate text-[11px] text-[var(--muted)]">
                      {item.note ? `${item.note} · ` : ""}
                      {relativeTime(item.createdAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="حذف از لیست سیاه"
                    disabled={busy === item.key}
                    onClick={() =>
                      void run(item.key, () => api<{ removed: number }>("/api/memory/blacklist", { method: "DELETE", body: { keys: [item.key] } }), () => "از لیست سیاه حذف شد")
                    }
                    className="press shrink-0 rounded-full bg-[var(--surface-2)] px-3 py-1 text-[12px] text-[var(--danger)] disabled:opacity-50"
                  >
                    حذف
                  </button>
                </div>
              ))}
            </Card>
          )}
          {next && (
            <Button variant="ghost" className="w-full" onClick={() => void loadMore()}>
              موارد بیشتر
            </Button>
          )}
        </div>
      </div>

      <div>
        <SectionTitle
          action={
            isSuper && stats && (stats.targets.PRIVACY || stats.targets.INVALID) ? (
              <button type="button" onClick={() => setConfirm({ kind: "targets" })} className="text-[12px] font-medium text-[var(--danger)]">
                فراموش کردن حریم خصوصی / نامعتبر
              </button>
            ) : undefined
          }
        >
          حافظه گروه‌ها
        </SectionTitle>
        {!stats && <ListSkeleton rows={2} />}
        {stats && !stats.groups.length && <Empty title="هنوز حافظه‌ای نیست" hint="بعد از اولین سفارش‌ها پر می‌شود." />}
        {!!stats?.groups.length && (
          <Card>
            {stats.groups.map((g, i) => (
              <div key={g.groupRef} className={`flex items-center justify-between gap-3 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{g.title || g.link || g.groupRef}</div>
                  <div className="truncate text-[11px] text-[var(--muted)]">
                    {faNum(g.n)} عضو شناخته‌شده · آخرین {relativeTime(g.last)}
                  </div>
                </div>
                {isSuper && (
                  <button
                    type="button"
                    onClick={() => setConfirm({ kind: "group", ref: g.groupRef, title: g.title || g.link || g.groupRef })}
                    className="press shrink-0 rounded-full bg-[var(--surface-2)] px-3 py-1 text-[12px] text-[var(--danger)]"
                  >
                    فراموش کن
                  </button>
                )}
              </div>
            ))}
          </Card>
        )}
      </div>

      <Dialog
        open={confirm !== null}
        title={confirm?.kind === "group" ? "فراموش کردن حافظه این گروه؟" : confirm?.kind === "clear" ? "خالی کردن لیست سیاه؟" : "فراموش کردن حریم خصوصی / نامعتبر؟"}
        text={
          confirm?.kind === "group"
            ? `${confirm.title}: سفارش‌های بعدی کسانی را که قبلاً اضافه شده‌اند دوباره امتحان می‌کنند.`
            : confirm?.kind === "clear"
              ? "همه موارد لیست سیاه پاک می‌شوند و دوباره قابل دعوت خواهند بود."
              : "کاربرانی که قبلاً به خاطر حریم خصوصی یا نامعتبر بودن رد شدند، در سفارش‌های بعدی دوباره امتحان می‌شوند."
        }
        confirmLabel="بله"
        danger
        busy={busy === "confirm"}
        onClose={() => setConfirm(null)}
        onConfirm={() => {
          const c = confirm;
          if (!c) return;
          const fn =
            c.kind === "group"
              ? () => api<{ removed: number }>(`/api/memory/group/${encodeURIComponent(c.ref)}`, { method: "DELETE" })
              : c.kind === "clear"
                ? () => api<{ removed: number }>("/api/memory/blacklist", { method: "DELETE", body: { all: true } })
                : () => api<{ removed: number }>("/api/memory/targets", { method: "DELETE", body: {} });
          void run("confirm", fn, (r) => `${faNum(r.removed)} مورد پاک شد`).then((r) => r && setConfirm(null));
        }}
      />
    </div>
  );
}
