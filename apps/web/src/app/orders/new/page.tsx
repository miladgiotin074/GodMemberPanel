"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { isValidGroupLink, parseTargetsDetailed } from "@gmp/shared/parse";
import { api, ApiError } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import { Button, Card, Field, Input, Notice, Segmented, StickyBar, TextArea } from "@/components/Shell";
import { toast } from "@/components/Toast";
import { duration, faNum, fromLocalInput, parseNum } from "@/lib/format";

const DRAFT_KEY = "gmp_order_draft";
/** Bigger drafts are not stored (localStorage is small and slow) */
const MAX_DRAFT_CHARS = 1_000_000;

type Options = {
  title: string;
  groupLink: string;
  maxAccounts: string;
  priority: "1" | "2" | "3";
  scheduleAt: string;
  parallelAccounts: string;
  invitesPerTurn: string;
  dailyAddCap: string;
  activeFrom: string;
  activeTo: string;
  ignoreMemory: boolean;
};

const EMPTY: Options = {
  title: "",
  groupLink: "",
  maxAccounts: "",
  priority: "2",
  scheduleAt: "",
  parallelAccounts: "",
  invitesPerTurn: "",
  dailyAddCap: "",
  activeFrom: "",
  activeTo: "",
  ignoreMemory: false,
};

type Preview = {
  valid: number;
  usernames: number;
  phones: number;
  duplicates: number;
  invalid: number;
  invalidSamples: string[];
  numericIds: number;
  groupKnown: boolean;
  linkValid: boolean | null;
  memory: { blacklisted: number; members: number; privacy: number; invalid: number };
  work: number;
  readyAccounts: number;
  accounts: number;
  capacity24h: number;
  etaHours: number | null;
};

type Local = { total: number; phones: number; duplicates: number; invalid: string[]; numericIds: number };

function readDraft(): { options: Options; text: string } | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<Options> & { targetsText?: string };
    return { options: { ...EMPTY, ...d, priority: (d.priority as Options["priority"]) || "2" }, text: d.targetsText || "" };
  } catch {
    return null;
  }
}

function optNum(v: string) {
  const n = parseNum(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

type CollectionOption = { id: string; groupTitle: string | null; groupLink: string; unused?: number };

export default function NewOrderPage() {
  return (
    <Suspense fallback={null}>
      <NewOrder />
    </Suspense>
  );
}

function NewOrder() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // ?collection=<id|all>: targets come from collected users (each used once)
  const initialCollection = searchParams.get("collection");
  const [source, setSource] = useState<"text" | "collected">(initialCollection ? "collected" : "text");
  const [collectionId, setCollectionId] = useState(initialCollection && initialCollection !== "all" ? initialCollection : "all");
  const [count, setCount] = useState("");
  const { data: colStats } = useApi<{ unused: number }>(source === "collected" ? "/api/collections/stats" : null);
  const { data: colList } = useApi<{ collections: CollectionOption[] }>(source === "collected" ? "/api/collections?limit=100" : null);
  const available = collectionId === "all" ? (colStats?.unused ?? 0) : (colList?.collections.find((c) => c.id === collectionId)?.unused ?? 0);
  const countN = count ? parseNum(count) : available;
  const countOk = Number.isInteger(countN) && countN >= 1 && countN <= available;
  const [opts, setOpts] = useState<Options>(EMPTY);
  const [advanced, setAdvanced] = useState(false);
  const [touchedLink, setTouchedLink] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [local, setLocal] = useState<Local>({ total: 0, phones: 0, duplicates: 0, invalid: [], numericIds: 0 });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [textVersion, setTextVersion] = useState(0);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { data: settingsData } = useApi<{ settings: { defaultCountryCode?: string } }>("/api/settings");
  const countryCode = settingsData?.settings?.defaultCountryCode ?? "98";

  const text = () => textRef.current?.value ?? "";

  // Restore an unfinished draft (the Mini App can be closed by accident)
  useEffect(() => {
    const d = readDraft();
    if (!d) return;
    setOpts(d.options);
    if (textRef.current) textRef.current.value = d.text;
    setTextVersion((v) => v + 1);
    if (d.options.scheduleAt || d.options.parallelAccounts || d.options.invitesPerTurn || d.options.dailyAddCap || d.options.activeFrom) setAdvanced(true);
  }, []);

  // Parse off the typing path: the textarea is uncontrolled, parsing waits for a pause
  useEffect(() => {
    const t = setTimeout(() => {
      const run = () => {
        const p = parseTargetsDetailed(text(), { defaultCountryCode: countryCode });
        setLocal({
          total: p.targets.length,
          phones: p.targets.filter((x) => x.kind === "PHONE").length,
          duplicates: p.duplicates,
          invalid: p.invalid,
          numericIds: p.numericIds.length,
        });
      };
      const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
      if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: 500 });
      else run();
    }, 250);
    return () => clearTimeout(t);
  }, [textVersion, countryCode]);

  // Save the draft (small ones only)
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const body = text();
        const empty = !opts.groupLink && !body && !opts.title;
        if (empty) localStorage.removeItem(DRAFT_KEY);
        else localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...opts, targetsText: body.length <= MAX_DRAFT_CHARS ? body : "" }));
      } catch {
        /* storage full / private mode */
      }
    }, 600);
    return () => clearTimeout(t);
  }, [opts, textVersion]);

  // Ask before closing the Mini App while there is unsaved input
  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    const dirty = Boolean(opts.groupLink || local.total);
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
  }, [opts.groupLink, local.total]);

  // Server preview: memory skips, accounts, duration (debounced)
  const previewSeq = useRef(0);
  useEffect(() => {
    if (!local.total) {
      setPreview(null);
      return;
    }
    const seq = ++previewSeq.current;
    const t = setTimeout(async () => {
      setPreviewing(true);
      try {
        const res = await api<Preview>("/api/orders/preview", {
          method: "POST",
          timeoutMs: 60_000,
          body: {
            groupLink: opts.groupLink.trim() || undefined,
            targetsText: text(),
            ignoreMemory: opts.ignoreMemory,
            maxAccounts: optNum(opts.maxAccounts),
            parallelAccounts: optNum(opts.parallelAccounts) ?? null,
          },
        });
        if (seq === previewSeq.current) setPreview(res);
      } catch {
        if (seq === previewSeq.current) setPreview(null);
      } finally {
        if (seq === previewSeq.current) setPreviewing(false);
      }
    }, 800);
    return () => clearTimeout(t);
  }, [local.total, opts.groupLink, opts.ignoreMemory, opts.maxAccounts, opts.parallelAccounts, textVersion]);

  const linkOk = isValidGroupLink(opts.groupLink);
  const linkError =
    fieldErrors.groupLink ||
    (touchedLink && opts.groupLink.trim() && !linkOk ? "لینک معتبر نیست. مثال: t.me/+AbCd… یا t.me/groupname یا ‎@groupname" : null);
  const hoursPartial = Boolean(opts.activeFrom) !== Boolean(opts.activeTo);
  const canSubmit = linkOk && (source === "collected" ? countOk : local.total > 0) && !submitting && !hoursPartial;

  const set = <K extends keyof Options>(key: K) => (value: Options[K]) => setOpts((d) => ({ ...d, [key]: value }));
  const onText = useCallback(() => setTextVersion((v) => v + 1), []);

  async function onFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast("حجم فایل بیشتر از ۵ مگابایت است", "danger");
      return;
    }
    const content = await file.text();
    if (textRef.current) textRef.current.value = textRef.current.value ? `${textRef.current.value.trimEnd()}\n${content}` : content;
    onText();
    toast(`فایل ${file.name} اضافه شد`);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setTouchedLink(true);
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    setFieldErrors({});
    try {
      const scheduledAt = opts.scheduleAt ? fromLocalInput(opts.scheduleAt) : null;
      const res = await api<{ order: { id: string; accountsAssigned: number; skipped: number; status: string } }>("/api/orders", {
        method: "POST",
        timeoutMs: 120_000,
        body: {
          title: opts.title.trim() || undefined,
          groupLink: opts.groupLink.trim(),
          ...(source === "collected"
            ? { fromCollection: { collectionId: collectionId === "all" ? null : collectionId, count: countN } }
            : { targetsText: text() }),
          maxAccounts: optNum(opts.maxAccounts),
          priority: Number(opts.priority),
          scheduledAt: scheduledAt || undefined,
          parallelAccounts: optNum(opts.parallelAccounts),
          invitesPerTurn: optNum(opts.invitesPerTurn),
          dailyAddCap: optNum(opts.dailyAddCap),
          activeFrom: opts.activeFrom ? Number(opts.activeFrom) : undefined,
          activeTo: opts.activeTo ? Number(opts.activeTo) : undefined,
          ignoreMemory: opts.ignoreMemory || undefined,
        },
      });
      try {
        localStorage.removeItem(DRAFT_KEY);
        window.Telegram?.WebApp?.disableClosingConfirmation?.();
      } catch {
        /* unsupported */
      }
      invalidate("/api/orders");
      invalidate("/api/dashboard");
      invalidate("/api/collections");
      const parts = ["سفارش ساخته شد"];
      if (res.order.skipped) parts.push(`${faNum(res.order.skipped)} مورد طبق حافظه رد شد`);
      if (res.order.status === "SCHEDULED") parts.push("در زمان تعیین‌شده شروع می‌شود");
      else parts.push(res.order.accountsAssigned ? `${faNum(res.order.accountsAssigned)} اکانت شروع می‌کند` : "با آزاد شدن سهمیه شروع می‌شود");
      toast(parts.join(" — "));
      router.replace(`/orders/${res.order.id}`);
    } catch (err) {
      const e2 = err instanceof ApiError ? err : null;
      setError(e2?.message || "خطا در ایجاد سفارش");
      if (e2?.fields) setFieldErrors(e2.fields);
      if (e2?.code === "INVALID_GROUP_LINK") setFieldErrors({ groupLink: e2.message });
      toast("ساخت سفارش ناموفق بود", "danger");
    } finally {
      setSubmitting(false);
    }
  }

  const skipped = preview ? preview.memory.blacklisted + preview.memory.members + preview.memory.privacy + preview.memory.invalid : 0;

  return (
    <form onSubmit={onSubmit} className="space-y-3 pt-3" noValidate>
      <Card className="space-y-4 p-4">
        <Field label="لینک گروه" htmlFor="groupLink" error={linkError} hint="لینک دعوت خصوصی (t.me/+…)، لینک عمومی یا ‎@یوزرنیم گروه">
          <Input
            id="groupLink"
            value={opts.groupLink}
            onChange={(e) => set("groupLink")(e.target.value)}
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
          <Input id="title" value={opts.title} onChange={(e) => set("title")(e.target.value)} placeholder="مثلاً کمپین امروز" maxLength={200} />
        </Field>
      </Card>

      <Segmented
        value={source}
        onChange={setSource}
        options={[
          { id: "text", label: "لیست هدف" },
          { id: "collected", label: "کاربران جمع‌آوری‌شده" },
        ]}
      />

      {source === "collected" && (
        <Card className="space-y-4 p-4">
          <Field label="از کدام جمع‌آوری" htmlFor="col-src">
            <select
              id="col-src"
              value={collectionId}
              onChange={(e) => setCollectionId(e.target.value)}
              className="h-12 w-full rounded-2xl bg-[var(--surface-2)] px-3 text-[15px] text-[var(--text)] outline-none focus:ring-2 focus:ring-[var(--accent)]"
            >
              <option value="all">همه ({faNum(colStats?.unused ?? 0)} آماده)</option>
              {(colList?.collections ?? [])
                .filter((c) => (c.unused ?? 0) > 0 || c.id === collectionId)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.groupTitle || c.groupLink} ({faNum(c.unused ?? 0)} آماده)
                  </option>
                ))}
            </select>
          </Field>
          <Field
            label="تعداد یوزرنیم"
            htmlFor="col-count"
            hint={`خالی = همه ${faNum(available)} یوزرنیم آماده. هر یوزرنیم فقط در یک سفارش استفاده می‌شود.`}
            error={count && !countOk ? `بین ۱ و ${faNum(available)}` : undefined}
          >
            <Input id="col-count" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} placeholder={faNum(available)} dir="ltr" />
          </Field>
          {available === 0 && <Notice tone="warn">کاربر آماده‌ای در این جمع‌آوری نیست.</Notice>}
        </Card>
      )}

      <Card className={`space-y-3 p-4 ${source === "collected" ? "hidden" : ""}`}>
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
              {faNum(local.total)} مورد
            </span>
          </div>
          <input ref={fileRef} type="file" accept=".txt,.csv,text/plain" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
        </div>
        <TextArea
          id="targets"
          ref={textRef}
          rows={8}
          defaultValue=""
          onInput={onText}
          placeholder={"@user1\n09121234567\n+44 7911 123456\nt.me/user2"}
          dir="ltr"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <div className="space-y-1 px-1 text-[12px] leading-5 text-[var(--muted)]">
          {local.total > 0 ? (
            <div>
              {faNum(local.total - local.phones)} یوزرنیم و {faNum(local.phones)} شماره
              {local.duplicates > 0 && ` · ${faNum(local.duplicates)} تکراری حذف شد`}
            </div>
          ) : (
            <div>هر خط یک یوزرنیم، لینک t.me یا شماره. شماره‌های ۰۹… با کد کشور {faNum(countryCode)} خوانده می‌شوند. ارقام فارسی هم قبول است.</div>
          )}
          {local.invalid.length > 0 && (
            <div className="text-[var(--warn)]">
              {faNum(local.invalid.length)} مورد نامعتبر نادیده گرفته می‌شود
              {local.numericIds > 0 && ` (${faNum(local.numericIds)} آیدی عددی — آیدی عددی قابل دعوت نیست، یوزرنیم یا شماره بدهید)`}:{" "}
              <span dir="ltr" className="break-all">
                {local.invalid.slice(0, 5).join(", ")}
                {local.invalid.length > 5 ? " …" : ""}
              </span>
            </div>
          )}
        </div>
      </Card>

      {source === "text" && local.total > 0 && (
        <Card className="space-y-2 p-4 text-[13px] leading-6">
          <div className="flex items-center justify-between">
            <span className="font-medium">پیش‌نمایش</span>
            {previewing && <span className="text-[11px] text-[var(--muted)]">در حال محاسبه…</span>}
          </div>
          {preview ? (
            <>
              {skipped > 0 && (
                <div className="text-[var(--warn)]">
                  {faNum(skipped)} مورد رد می‌شود:
                  {preview.memory.members ? ` ${faNum(preview.memory.members)} از قبل به همین گروه اضافه شده‌اند ·` : ""}
                  {preview.memory.blacklisted ? ` ${faNum(preview.memory.blacklisted)} در لیست سیاه ·` : ""}
                  {preview.memory.privacy ? ` ${faNum(preview.memory.privacy)} قبلاً به خاطر حریم خصوصی رد شده ·` : ""}
                  {preview.memory.invalid ? ` ${faNum(preview.memory.invalid)} قبلاً نامعتبر بوده` : ""}
                </div>
              )}
              <div>
                {faNum(preview.work)} هدف برای دعوت · {faNum(preview.accounts)} اکانت شروع می‌کند ({faNum(preview.readyAccounts)} آماده در استخر)
              </div>
              {preview.etaHours != null && preview.work > 0 && (
                <div className="text-[var(--muted)]">
                  زمان تقریبی: {duration(preview.etaHours * 3600_000)} · ظرفیت ۲۴ ساعته استخر: {faNum(preview.capacity24h)} دعوت
                </div>
              )}
              {preview.work > preview.capacity24h && (
                <div className="text-[var(--warn)]">تعداد هدف از ظرفیت ۲۴ ساعته استخر بیشتر است؛ سفارش در چند روز انجام می‌شود.</div>
              )}
              {preview.readyAccounts === 0 && <div className="text-[var(--warn)]">الان اکانت آماده‌ای نیست؛ سفارش با آزاد شدن سهمیه شروع می‌شود.</div>}
              {!preview.groupKnown && opts.groupLink && linkOk && (
                <div className="text-[11px] text-[var(--muted)]">این گروه قبلاً دیده نشده؛ حافظه «از قبل عضو» بعد از اولین عضویت اعمال می‌شود.</div>
              )}
            </>
          ) : (
            !previewing && <div className="text-[var(--muted)]">لینک و لیست را وارد کنید.</div>
          )}
        </Card>
      )}

      <Card className="space-y-4 p-4">
        <Field label="اولویت" htmlFor="priority">
          <Segmented
            value={opts.priority}
            onChange={set("priority")}
            options={[
              { id: "1", label: "بالا" },
              { id: "2", label: "معمولی" },
              { id: "3", label: "کم" },
            ]}
          />
        </Field>
        <button type="button" onClick={() => setAdvanced((v) => !v)} className="press text-[13px] font-medium text-[var(--accent)]" aria-expanded={advanced}>
          {advanced ? "بستن تنظیمات بیشتر" : "زمان‌بندی، ساعت کاری و محدودیت‌ها…"}
        </button>
        {advanced && (
          <div className="space-y-4">
            <Field label="زمان شروع (اختیاری)" htmlFor="scheduleAt" hint="خالی = همین الان. ساعت به وقت تنظیمات پنل" error={fieldErrors.scheduledAt}>
              <Input id="scheduleAt" type="datetime-local" value={opts.scheduleAt} onChange={(e) => set("scheduleAt")(e.target.value)} dir="ltr" />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="از ساعت" htmlFor="activeFrom" error={hoursPartial ? "هر دو ساعت را وارد کنید" : undefined}>
                <HourSelect id="activeFrom" value={opts.activeFrom} onChange={set("activeFrom")} />
              </Field>
              <Field label="تا ساعت" htmlFor="activeTo" hint="مثلاً ۹ تا ۲۳؛ خالی = همیشه">
                <HourSelect id="activeTo" value={opts.activeTo} onChange={set("activeTo")} />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="اکانت هم‌زمان" htmlFor="parallelAccounts" hint="خالی = تنظیمات" error={fieldErrors.parallelAccounts}>
                <Input id="parallelAccounts" inputMode="numeric" value={opts.parallelAccounts} onChange={(e) => set("parallelAccounts")(e.target.value)} placeholder="پیش‌فرض" dir="ltr" />
              </Field>
              <Field label="سقف ادد روزانه سفارش" htmlFor="dailyAddCap" hint="در ۲۴ ساعت" error={fieldErrors.dailyAddCap}>
                <Input id="dailyAddCap" inputMode="numeric" value={opts.dailyAddCap} onChange={(e) => set("dailyAddCap")(e.target.value)} placeholder="بدون سقف" dir="ltr" />
              </Field>
            </div>
            <Field label="دعوت هر اکانت در هر نوبت" htmlFor="invitesPerTurn" hint="بعد از این تعداد دعوت، اکانت از گروه خارج می‌شود. خالی = تنظیمات" error={fieldErrors.invitesPerTurn}>
              <Input id="invitesPerTurn" inputMode="numeric" value={opts.invitesPerTurn} onChange={(e) => set("invitesPerTurn")(e.target.value)} placeholder="پیش‌فرض" dir="ltr" />
            </Field>
            <Field label="حداکثر اکانت برای این سفارش" htmlFor="maxAccounts" hint="خالی = مقدار پیش‌فرض تنظیمات" error={fieldErrors.maxAccounts}>
              <Input id="maxAccounts" inputMode="numeric" value={opts.maxAccounts} onChange={(e) => set("maxAccounts")(e.target.value)} placeholder="پیش‌فرض" dir="ltr" />
            </Field>
            <label className="flex items-start gap-3 text-[13px] leading-6">
              <input type="checkbox" checked={opts.ignoreMemory} onChange={(e) => set("ignoreMemory")(e.target.checked)} className="mt-1 h-5 w-5 accent-[var(--accent)]" />
              <span>
                حافظه را نادیده بگیر
                <span className="block text-[11px] text-[var(--muted)]">کسانی که قبلاً اضافه شده‌اند یا رد شده‌اند دوباره امتحان می‌شوند (لیست سیاه همچنان اعمال می‌شود).</span>
              </span>
            </label>
          </div>
        )}
      </Card>

      {error && <Notice tone="danger">{error}</Notice>}
      <StickyBar>
        <Button type="submit" disabled={!canSubmit} loading={submitting} className="w-full shadow-[0_8px_24px_rgba(0,0,0,0.25)]">
          {submitting
            ? "در حال ساخت…"
            : opts.scheduleAt
              ? "زمان‌بندی سفارش"
              : source === "collected"
                ? `شروع دعوت ${faNum(countOk ? countN : 0)} نفر`
                : local.total
                ? `شروع دعوت ${faNum(preview ? preview.work : local.total)} نفر`
                : "شروع سفارش"}
        </Button>
      </StickyBar>
    </form>
  );
}

function HourSelect({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-12 w-full rounded-2xl bg-[var(--surface-2)] px-3 text-[15px] text-[var(--text)] outline-none focus:ring-2 focus:ring-[var(--accent)]"
    >
      <option value="">—</option>
      {Array.from({ length: 24 }, (_, h) => (
        <option key={h} value={String(h)}>
          {faNum(h)}:۰۰
        </option>
      ))}
    </select>
  );
}
