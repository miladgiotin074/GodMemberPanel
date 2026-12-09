"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { isValidGroupLink, parseTargetsDetailed } from "@gmp/shared/parse";
import { api } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import { Button, Card, faNum, Field, Input, Notice, StickyBar, TextArea } from "@/components/Shell";
import { toast } from "@/components/Toast";

const DRAFT_KEY = "gmp_order_draft";

type Draft = { title: string; groupLink: string; targetsText: string; maxAccounts: string };

export default function NewOrderPage() {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>({ title: "", groupLink: "", targetsText: "", maxAccounts: "" });
  const [touchedLink, setTouchedLink] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { data: dash } = useApi<{ availableAccounts: number; totalAccounts: number }>("/api/dashboard");

  // Restore an unfinished draft (the Mini App can be closed by accident)
  useEffect(() => {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) setDraft((d) => ({ ...d, ...JSON.parse(raw) }));
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      const empty = !draft.groupLink && !draft.targetsText && !draft.title;
      if (empty) localStorage.removeItem(DRAFT_KEY);
      else localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    }, 400);
    return () => clearTimeout(t);
  }, [draft]);

  // Ask before closing the Mini App while there is unsaved input
  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    const dirty = Boolean(draft.groupLink || draft.targetsText);
    try {
      if (dirty) tg?.enableClosingConfirmation?.();
      else tg?.disableClosingConfirmation?.();
    } catch {
      /* unsupported */
    }
    return () => {
      try {
        tg?.disableClosingConfirmation?.();
      } catch {
        /* unsupported */
      }
    };
  }, [draft.groupLink, draft.targetsText]);

  const parsed = useMemo(() => parseTargetsDetailed(draft.targetsText), [draft.targetsText]);
  const phones = parsed.targets.filter((item) => item.kind === "PHONE").length;
  const users = parsed.targets.length - phones;
  const linkOk = isValidGroupLink(draft.groupLink);
  const linkError = touchedLink && draft.groupLink.trim() && !linkOk ? "لینک معتبر نیست. مثال: t.me/+AbCd… یا t.me/groupname یا ‎@groupname" : null;
  const maxAccountsNum = draft.maxAccounts ? Number(draft.maxAccounts) : undefined;
  const noAccounts = dash && dash.availableAccounts === 0;
  const canSubmit = linkOk && parsed.targets.length > 0 && !loading;

  const set = (key: keyof Draft) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));

  async function onFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast("حجم فایل بیشتر از ۵ مگابایت است", "danger");
      return;
    }
    const text = await file.text();
    setDraft((d) => ({ ...d, targetsText: d.targetsText ? `${d.targetsText.trimEnd()}\n${text}` : text }));
    toast(`فایل ${file.name} اضافه شد`);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setTouchedLink(true);
    if (!canSubmit) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ order: { id: string; accountsAssigned: number } }>("/api/orders", {
        method: "POST",
        body: {
          title: draft.title.trim() || undefined,
          groupLink: draft.groupLink.trim(),
          // send the normalized list — smaller payload, same result
          targetsText: parsed.targets.map((t) => t.value).join("\n"),
          maxAccounts: maxAccountsNum && maxAccountsNum > 0 ? maxAccountsNum : undefined,
        },
      });
      localStorage.removeItem(DRAFT_KEY);
      try {
        window.Telegram?.WebApp?.disableClosingConfirmation?.();
      } catch {
        /* unsupported */
      }
      invalidate("/api/orders");
      invalidate("/api/dashboard");
      toast(
        res.order.accountsAssigned
          ? `سفارش ساخته شد — ${faNum(res.order.accountsAssigned)} اکانت شروع به کار می‌کند`
          : "سفارش ساخته شد — همه اکانت‌ها در استراحت هستند؛ با آزاد شدن سهمیه شروع می‌شود",
      );
      router.replace(`/orders/${res.order.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "خطا در ایجاد سفارش");
      toast("ساخت سفارش ناموفق بود", "danger");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3 pt-3" noValidate>
      {noAccounts && (
        <Notice tone="warn">
          الان اکانت آزادی در استخر نیست (همه در استراحت، سقف یا خاموش هستند). سفارش ساخته نمی‌شود تا یک اکانت آزاد شود.
        </Notice>
      )}

      <Card className="space-y-4 p-4">
        <Field label="لینک گروه" htmlFor="groupLink" error={linkError} hint="لینک دعوت خصوصی، لینک عمومی یا یوزرنیم گروه">
          <Input
            id="groupLink"
            value={draft.groupLink}
            onChange={set("groupLink")}
            onBlur={() => setTouchedLink(true)}
            invalid={Boolean(linkError)}
            placeholder="https://t.me/+AbCdEf…"
            dir="ltr"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
        <Field label="عنوان (اختیاری)" htmlFor="title">
          <Input id="title" value={draft.title} onChange={set("title")} placeholder="مثلاً کمپین امروز" maxLength={200} />
        </Field>
      </Card>

      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="targets" className="px-1 text-[12px] text-[var(--muted)]">
            لیست هدف
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="press rounded-full bg-[var(--surface-2)] px-3 py-1 text-[12px] font-medium text-[var(--text)]"
            >
              از فایل
            </button>
            <span className="rounded-full bg-[var(--accent-dim)] px-2.5 py-1 text-[12px] font-medium tabular-nums text-[var(--accent)]">
              {faNum(parsed.targets.length)} مورد
            </span>
          </div>
          <input ref={fileRef} type="file" accept=".txt,.csv,text/plain" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
        </div>
        <TextArea
          id="targets"
          rows={8}
          value={draft.targetsText}
          onChange={set("targetsText")}
          placeholder={"@user1\n+98 912 123 4567\nt.me/user2"}
          dir="ltr"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <div className="space-y-1 px-1 text-[12px] leading-5 text-[var(--muted)]">
          {parsed.targets.length > 0 ? (
            <div>
              {faNum(users)} یوزرنیم و {faNum(phones)} شماره
              {parsed.duplicates > 0 && ` · ${faNum(parsed.duplicates)} تکراری حذف شد`}
            </div>
          ) : (
            <div>هر خط یک یوزرنیم، لینک t.me یا شماره با کد کشور. ویرگول و فاصله هم جداکننده است.</div>
          )}
          {parsed.invalid.length > 0 && (
            <div className="text-[var(--warn)]">
              {faNum(parsed.invalid.length)} مورد نامعتبر نادیده گرفته می‌شود:{" "}
              <span dir="ltr" className="break-all">
                {parsed.invalid.slice(0, 5).join(", ")}
                {parsed.invalid.length > 5 ? " …" : ""}
              </span>
            </div>
          )}
        </div>
      </Card>

      <Card className="p-4">
        <Field
          label="حداکثر اکانت برای این سفارش (اختیاری)"
          htmlFor="maxAccounts"
          hint={dash ? `${faNum(dash.availableAccounts)} اکانت همین الان آماده است. خالی = مقدار پیش‌فرض تنظیمات` : "خالی = مقدار پیش‌فرض تنظیمات"}
        >
          <Input
            id="maxAccounts"
            type="number"
            min={1}
            inputMode="numeric"
            value={draft.maxAccounts}
            onChange={set("maxAccounts")}
            placeholder="پیش‌فرض"
            dir="ltr"
          />
        </Field>
      </Card>

      {error && <Notice tone="danger">{error}</Notice>}
      <StickyBar>
        <Button type="submit" disabled={!canSubmit} loading={loading} className="w-full shadow-[0_8px_24px_rgba(0,0,0,0.25)]">
          {loading ? "در حال ساخت…" : parsed.targets.length ? `شروع دعوت ${faNum(parsed.targets.length)} نفر` : "شروع سفارش"}
        </Button>
      </StickyBar>
    </form>
  );
}
