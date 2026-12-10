"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { PACING_PRESETS, type PresetName } from "@gmp/shared/constants";
import { checkSettings, NUMBER_RULES, type NumberRule } from "@gmp/shared/settings-rules";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { invalidate, useApi } from "@/hooks/useApi";
import { Button, Card, ChevronIcon, Field, Input, ListSkeleton, Notice, SectionTitle, Skeleton, statusLabel, StickyBar } from "@/components/Shell";
import { toast } from "@/components/Toast";
import { faNum, parseNum, setPanelTimezone } from "@/lib/format";

type Values = Record<string, string | boolean>;
type ServerSettings = Record<string, string | number | boolean | null>;

type FieldDef = {
  key: string;
  label: string;
  /** seconds = stored in ms, shown in seconds */
  type?: "number" | "seconds" | "text" | "password" | "toggle" | "hour";
  hint?: string;
  step?: string;
};

const groups: Array<{ id: string; title: string; hint?: string; fields: FieldDef[] }> = [
  {
    id: "proxy",
    title: "پروکسی SOCKS5",
    hint: "همه اتصال‌های MTProto اکانت‌ها از این پروکسی عبور می‌کنند.",
    fields: [
      { key: "proxyHost", label: "آدرس", type: "text" },
      { key: "proxyPort", label: "پورت", type: "number" },
      { key: "proxyUsername", label: "یوزرنیم (اختیاری)", type: "text" },
      { key: "proxyPassword", label: "رمز (اختیاری)", type: "password" },
    ],
  },
  {
    id: "api",
    title: "Telegram API",
    hint: "از my.telegram.org دریافت کنید.",
    fields: [
      { key: "apiId", label: "api_id", type: "number" },
      { key: "apiHash", label: "api_hash", type: "password" },
    ],
  },
  {
    id: "pace",
    title: "سرعت دعوت",
    hint: "فاصله بیشتر = ریسک محدودیت کمتر. زمان‌ها به ثانیه.",
    fields: [
      { key: "inviteDelayMinMs", label: "حداقل فاصله بین دعوت‌ها (ثانیه)", type: "seconds", hint: "هر اکانت بین دو دعوت، عددی تصادفی بین حداقل و حداکثر صبر می‌کند." },
      { key: "inviteDelayMaxMs", label: "حداکثر فاصله بین دعوت‌ها (ثانیه)", type: "seconds" },
      { key: "joinDelayMs", label: "مکث قبل از عضویت در گروه (ثانیه)", type: "seconds" },
      { key: "leaveDelayMs", label: "مکث قبل از ترک گروه (ثانیه)", type: "seconds" },
      { key: "accountSwitchDelayMs", label: "مکث بین تعویض اکانت (ثانیه)", type: "seconds" },
    ],
  },
  {
    id: "caps",
    title: "سقف هر اکانت",
    hint: "همه سقف‌ها پنجره‌ی چرخان هستند: «۲۴ ساعت» یعنی ۲۴ ساعت گذشته از همین لحظه. اکانتی که به سقف برسد خودکار کنار می‌رود و بعد از آزاد شدن سهمیه دوباره استفاده می‌شود.",
    fields: [
      { key: "maxAddsPerAccount24h", label: "سقف ادد موفق در ۲۴ ساعت", type: "number", hint: "فقط کاربرانی که واقعاً اضافه شدند حساب می‌شوند." },
      { key: "maxInvitesPerAccountPerDay", label: "سقف درخواست دعوت در ۲۴ ساعت", type: "number", hint: "هر درخواستی که به تلگرام رسید (موفق، حریم خصوصی، خطا)." },
      { key: "maxInvitesPerAccountPerHour", label: "سقف درخواست دعوت در ۱ ساعت", type: "number" },
      { key: "maxJoinsPerAccount24h", label: "سقف عضویت در گروه در ۲۴ ساعت", type: "number", hint: "اکانتی که از قبل عضو گروه است شامل نمی‌شود." },
      { key: "maxContactImportsPerAccount24h", label: "سقف افزودن شماره (مخاطب) در ۲۴ ساعت", type: "number", hint: "برای هدف‌های شماره‌ای؛ بعد از سقف اکانت فقط یوزرنیم دعوت می‌کند. ۰ = شماره نه." },
    ],
  },
  {
    id: "run",
    title: "اجرای سفارش",
    fields: [
      {
        key: "invitesPerTurn",
        label: "دعوت هر اکانت در هر نوبت",
        type: "number",
        hint: "هر اکانت کاربرهایش را قبل از عضویت پیدا می‌کند، عضو می‌شود، حداکثر همین تعداد دعوت (موفق یا ناموفق) می‌فرستد و بلافاصله از گروه خارج می‌شود. نوبت بعد را اکانت دیگری می‌گیرد.",
      },
      { key: "parallelAccountsPerOrder", label: "حداکثر اکانت هم‌زمان روی یک سفارش", type: "number", hint: "فقط به اندازه نیاز استفاده می‌شود؛ اکانت تا هدفی نگیرد وارد گروه نمی‌شود." },
      { key: "maxAccountsPerOrder", label: "حداکثر کل اکانت‌های یک سفارش", type: "number" },
      { key: "maxConcurrentAccountsGlobal", label: "حداکثر اکانت متصل هم‌زمان (کل سیستم)", type: "number", hint: "سقف واقعی اتصال‌های هم‌زمان به تلگرام." },
      { key: "orderConcurrency", label: "سفارش‌های هم‌زمان", type: "number", hint: "چند سفارش کنار هم پیش بروند (بدون نیاز به ری‌استارت)." },
      {
        key: "leaveAfterOrder",
        label: "ترک گروه بلافاصله بعد از کار",
        type: "toggle",
        hint: "هر اکانت همین که نوبتش تمام شود از گروه خارج می‌شود. گروهی که اکانت از قبل عضوش بوده هیچ‌وقت ترک نمی‌شود.",
      },
    ],
  },
  {
    id: "flood",
    title: "مدیریت محدودیت",
    fields: [
      { key: "floodSleepThresholdSec", label: "صبر خودکار برای FloodWait تا (ثانیه)", type: "number", hint: "محدودیت‌های کوتاه‌تر با صبر رد می‌شوند و اکانت آهسته‌تر ادامه می‌دهد؛ بلندترها اکانت را به استراحت می‌برند." },
      { key: "floodCooldownMultiplier", label: "ضریب استراحت بعد از فلود", type: "number", step: "0.1", hint: "مثلاً ۱.۵ یعنی ۵۰٪ بیشتر از زمان اعلامی تلگرام." },
      { key: "peerFloodDisableHours", label: "ساعت استراحت بعد از محدودیت اسپم", type: "number" },
      { key: "maxJoinRetries", label: "تلاش مجدد عضویت (خطای شبکه)", type: "number" },
      { key: "breakerWindowMin", label: "بازه شمارش محدودیت اسپم (دقیقه)", type: "number" },
      { key: "breakerOrderSignals", label: "توقف سفارش بعد از این تعداد اکانت محدود", type: "number", hint: "چند اکانت مختلف در همان بازه محدودیت اسپم بگیرند → سفارش صبر می‌کند." },
      { key: "breakerOrderCooldownMin", label: "مدت توقف سفارش (دقیقه)", type: "number" },
      { key: "breakerPoolSignals", label: "توقف کل استخر بعد از این تعداد", type: "number", hint: "در همه سفارش‌ها روی هم؛ معمولاً یعنی آی‌پی پروکسی مشکل دارد." },
      { key: "breakerPoolCooldownMin", label: "مدت توقف کل استخر (دقیقه)", type: "number" },
    ],
  },
  {
    id: "memory",
    title: "حافظه هدف‌ها",
    hint: "حافظه فقط باعث رد شدن هدف می‌شود، نه دعوت بیشتر.",
    fields: [
      { key: "memorySkipMembers", label: "رد کردن کسانی که قبلاً به همان گروه اضافه شده‌اند", type: "toggle" },
      { key: "memoryPrivacyDays", label: "به خاطر سپردن «حریم خصوصی» (روز)", type: "number", hint: "۰ = خاموش" },
      { key: "memoryInvalidDays", label: "به خاطر سپردن «نامعتبر» (روز)", type: "number", hint: "۰ = خاموش" },
    ],
  },
  {
    id: "notify",
    title: "اعلان‌های ربات",
    hint: "به همه ادمین‌های فعالی که اعلان را خاموش نکرده‌اند فرستاده می‌شود.",
    fields: [
      { key: "notifyOrderCompleted", label: "سفارش تمام شد", type: "toggle" },
      { key: "notifyOrderFailed", label: "سفارش متوقف شد", type: "toggle" },
      { key: "notifyOrderStalled", label: "سفارش بدون پیشرفت مانده", type: "toggle" },
      { key: "stallHours", label: "بدون پیشرفت بعد از (ساعت)", type: "number" },
      { key: "notifyBreaker", label: "توقف به خاطر محدودیت اسپم", type: "toggle" },
      { key: "notifyAccountsLost", label: "اکانت از دسترس خارج شد", type: "toggle" },
      { key: "notifyPoolLow", label: "اکانت آماده کم است", type: "toggle" },
      { key: "poolLowThreshold", label: "حد هشدار اکانت آماده", type: "number" },
      { key: "notifyWorkerDown", label: "ورکر قطع شد", type: "toggle" },
      { key: "dailyReportHour", label: "ساعت گزارش روزانه", type: "hour", hint: "خاموش = بدون گزارش" },
    ],
  },
  {
    id: "locale",
    title: "منطقه و نگهداری",
    fields: [
      { key: "timezone", label: "منطقه زمانی", type: "text", hint: "مثلاً Asia/Tehran — همه زمان‌ها، «امروز» و ساعت کاری سفارش‌ها با این حساب می‌شوند." },
      { key: "defaultCountryCode", label: "کد کشور شماره‌های محلی", type: "text", hint: "۹۸: شماره ۰۹۱۲… به ‎+۹۸۹۱۲… تبدیل می‌شود." },
      { key: "retentionDays", label: "نگهداری گزارش سفارش‌های تمام‌شده (روز)", type: "number" },
      { key: "autoHealthHours", label: "بررسی خودکار اکانت‌ها هر (ساعت)", type: "number", hint: "۰ = خاموش" },
    ],
  },
];
const fields = groups.flatMap((g) => g.fields);
const SECRET_KEYS = ["proxyPassword", "apiHash"];
const PRESET_FA: Record<PresetName, { label: string; hint: string }> = {
  safe: { label: "ایمن", hint: "کندتر، کمترین ریسک" },
  balanced: { label: "متعادل", hint: "پیشنهادی" },
  fast: { label: "سریع", hint: "ریسک محدودیت بیشتر" },
};

function toForm(s: ServerSettings): Values {
  const v: Values = {};
  for (const f of fields) {
    const raw = s[f.key];
    if (f.type === "toggle") v[f.key] = Boolean(raw);
    else if (SECRET_KEYS.includes(f.key)) v[f.key] = "";
    else if (f.type === "seconds") v[f.key] = raw == null ? "" : String(Number(raw) / 1000);
    else v[f.key] = raw == null ? "" : String(raw);
  }
  return v;
}

/** Form values → the numbers / strings the server stores */
function toServer(v: Values, keys: string[]) {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const f = fields.find((x) => x.key === key)!;
    const raw = v[key];
    if (f.type === "toggle") out[key] = Boolean(raw);
    else if (f.type === "seconds") out[key] = Math.round(parseNum(String(raw)) * 1000);
    else if (f.type === "number" || f.type === "hour") out[key] = parseNum(String(raw));
    else out[key] = String(raw).trim();
  }
  return out;
}

/** Throughput of one account under these values (invites per hour) */
function perAccountHour(v: Values) {
  const min = parseNum(String(v.inviteDelayMinMs)) || 1;
  const max = parseNum(String(v.inviteDelayMaxMs)) || min;
  const avg = (min + max) / 2 + 3;
  return Math.min(parseNum(String(v.maxInvitesPerAccountPerHour)) || 0, Math.floor(3600 / avg));
}

export default function SettingsPage() {
  const { admin, logout } = useAuth();
  const { data, error, loading } = useApi<{ settings: ServerSettings }>("/api/settings");
  const { data: me } = useApi<{ admin: { notify: boolean; envLocked: boolean } }>("/api/auth/me");
  const [original, setOriginal] = useState<Values>({});
  const [values, setValues] = useState<Values>({});
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearPassword, setClearPassword] = useState(false);
  const [myNotify, setMyNotify] = useState<boolean | null>(null);
  const loaded = useRef(false);

  const readonly = admin?.role !== "SUPER_ADMIN";
  const changed = useMemo(() => fields.filter((f) => String(values[f.key] ?? "") !== String(original[f.key] ?? "")).map((f) => f.key), [values, original]);
  const dirty = changed.length > 0 || clearPassword;

  // Fill the form on first load only: a background refresh must not wipe what is being typed
  useEffect(() => {
    if (!data) return;
    setPanelTimezone(String(data.settings.timezone ?? ""));
    if (loaded.current && dirty) return;
    loaded.current = true;
    const f = toForm(data.settings);
    setOriginal(f);
    setValues(f);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    if (me) setMyNotify(me.admin.notify);
  }, [me]);

  // Unsaved changes: ask before the Mini App / tab is closed
  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    const onBefore = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    try {
      if (dirty) tg?.enableClosingConfirmation?.();
      else tg?.disableClosingConfirmation?.();
    } catch {
      /* unsupported */
    }
    if (dirty) window.addEventListener("beforeunload", onBefore);
    return () => {
      window.removeEventListener("beforeunload", onBefore);
      try {
        tg?.disableClosingConfirmation?.();
      } catch {
        /* unsupported */
      }
    };
  }, [dirty]);

  // Same rules as the server (shared code)
  const errors = useMemo(() => {
    const out: Record<string, string> = { ...serverErrors };
    const patch = toServer(values, changed.filter((k) => !(SECRET_KEYS.includes(k) && !values[k])));
    const current = toServer(original, Object.keys(original).filter((k) => !SECRET_KEYS.includes(k)));
    for (const issue of checkSettings(patch, current)) {
      const key = issue.field === "inviteDelayMinMs" && issue.code === "DELAY_RANGE" ? "inviteDelayMaxMs" : issue.field;
      out[key] = issue.message;
    }
    for (const key of changed) {
      const f = fields.find((x) => x.key === key);
      if (f && (f.type === "number" || f.type === "seconds") && String(values[key]).trim() === "" && key !== "apiId") out[key] = "مقدار لازم است";
    }
    return out;
  }, [values, changed, original, serverErrors]);
  const hasErrors = Object.keys(errors).length > 0;
  const preset = useMemo(() => {
    const v = toServer(values, Object.keys(PACING_PRESETS.balanced));
    for (const name of Object.keys(PACING_PRESETS) as PresetName[]) {
      const p = PACING_PRESETS[name];
      if ((Object.keys(p) as Array<keyof typeof p>).every((k) => Number(v[k]) === p[k])) return name;
    }
    return null;
  }, [values]);

  function applyPreset(name: PresetName) {
    const p = PACING_PRESETS[name];
    setValues((cur) => {
      const next = { ...cur };
      for (const [k, val] of Object.entries(p)) {
        const f = fields.find((x) => x.key === k);
        next[k] = f?.type === "seconds" ? String(val / 1000) : String(val);
      }
      return next;
    });
    setServerErrors({});
  }

  async function save() {
    if (hasErrors) {
      toast("چند مقدار نامعتبر است", "danger");
      return;
    }
    setBusy(true);
    try {
      const keys = changed.filter((k) => !(SECRET_KEYS.includes(k) && !String(values[k]).trim()));
      const body = toServer(values, keys);
      if (clearPassword) body.clearProxyPassword = true;
      const res = await api<{ settings: ServerSettings }>("/api/settings", { method: "PATCH", body });
      const f = toForm(res.settings);
      setOriginal(f);
      setValues(f);
      setClearPassword(false);
      setServerErrors({});
      setPanelTimezone(String(res.settings.timezone ?? ""));
      invalidate("/api/settings");
      invalidate("/api/dashboard");
      toast("تنظیمات ذخیره شد");
    } catch (e) {
      const err = e instanceof ApiError ? e : null;
      if (err?.fields) setServerErrors(err.fields);
      toast(err?.message ?? "ذخیره نشد", "danger");
    } finally {
      setBusy(false);
    }
  }

  async function testProxy() {
    setTesting(true);
    try {
      const r = await api<{ ok: boolean; ms: number; error?: string }>("/api/settings/test-proxy", { method: "POST", body: {} });
      if (r.ok) toast(`پروکسی در دسترس است (${faNum(r.ms)} میلی‌ثانیه)`);
      else toast(`پروکسی جواب نداد: ${r.error || "نامشخص"}`, "danger");
    } catch (e) {
      toast(e instanceof Error ? e.message : "تست ناموفق بود", "danger");
    } finally {
      setTesting(false);
    }
  }

  async function toggleMyNotify() {
    const next = !myNotify;
    setMyNotify(next);
    try {
      await api("/api/admins/me", { method: "PATCH", body: { notify: next } });
      invalidate("/api/auth/me");
      toast(next ? "اعلان‌های ربات برای شما روشن شد" : "اعلان‌های ربات برای شما خاموش شد");
    } catch (e) {
      setMyNotify(!next);
      toast(e instanceof Error ? e.message : "ذخیره نشد", "danger");
    }
  }

  const set = (key: string, value: string | boolean) => {
    setValues((cur) => ({ ...cur, [key]: value }));
    if (serverErrors[key]) setServerErrors(({ [key]: _, ...rest }) => rest);
  };

  return (
    <div className="space-y-4 pt-3">
      <Card className="flex items-center gap-3 px-4 py-4">
        <div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-[var(--accent)] text-base font-bold text-[var(--on-accent)]">
          {(admin?.displayName || admin?.username || "A").slice(0, 1).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold">{admin?.displayName || admin?.username || admin?.telegramId}</div>
          <div className="text-[12px] text-[var(--muted)]">
            {statusLabel[admin?.role || ""] || admin?.role} · <span dir="ltr">{admin?.telegramId}</span>
          </div>
        </div>
      </Card>
      {myNotify !== null && <Toggle label="دریافت اعلان‌های ربات (فقط برای من)" on={myNotify} onToggle={() => void toggleMyNotify()} card />}

      <div className="overflow-hidden rounded-3xl bg-[var(--surface)]">
        <NavRow href="/collect" title="جمع‌آوری هدف از گروه" hint="یوزرنیم کاربران فعال یک گروه برای سفارش‌ها" />
        <NavRow href="/memory" title="لیست سیاه و حافظه" hint="کسانی که هیچ‌وقت دعوت نشوند، و آنچه از سفارش‌های قبلی می‌دانیم" />
        {!readonly && <NavRow href="/admins" title="ادمین‌ها" hint="چه کسانی به پنل دسترسی دارند" />}
        {!readonly && <NavRow href="/audit" title="گزارش کارهای ادمین‌ها" hint="چه کسی، چه وقت، چه کاری کرد" />}
      </div>

      {loading && !data && (
        <div className="space-y-3">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <ListSkeleton rows={4} />
        </div>
      )}
      {error && !data && <Notice tone="danger">{error}</Notice>}

      {data &&
        groups.map((group) => (
          <div key={group.id}>
            <SectionTitle
              action={
                group.id === "proxy" && !readonly ? (
                  <Button size="sm" variant="soft" loading={testing} disabled={dirty} onClick={() => void testProxy()}>
                    تست پروکسی
                  </Button>
                ) : undefined
              }
            >
              {group.title}
            </SectionTitle>
            <Card className="space-y-4 p-4">
              {group.hint && <p className="text-[12px] leading-5 text-[var(--muted)]">{group.hint}</p>}
              {group.id === "pace" && (
                <div className="space-y-2">
                  <div className="grid grid-cols-3 gap-2">
                    {(Object.keys(PACING_PRESETS) as PresetName[]).map((name) => (
                      <button
                        key={name}
                        type="button"
                        disabled={readonly}
                        onClick={() => applyPreset(name)}
                        className={`press rounded-2xl px-2 py-2 text-center disabled:opacity-60 ${preset === name ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)]"}`}
                      >
                        <div className="text-[13px] font-semibold">{PRESET_FA[name].label}</div>
                        <div className={`text-[10px] ${preset === name ? "opacity-80" : "text-[var(--muted)]"}`}>{PRESET_FA[name].hint}</div>
                      </button>
                    ))}
                  </div>
                  <div className="text-[11px] leading-5 text-[var(--muted)]">
                    {preset ? `حالت فعلی: ${PRESET_FA[preset].label}` : "حالت فعلی: سفارشی"} · هر اکانت حدود {faNum(perAccountHour(values))} دعوت در ساعت و حداکثر{" "}
                    {faNum(parseNum(String(values.maxAddsPerAccount24h)) || 0)} ادد در ۲۴ ساعت.
                  </div>
                </div>
              )}
              {group.fields.map((field) => {
                if (field.type === "toggle") {
                  return <Toggle key={field.key} label={field.label} hint={field.hint} on={Boolean(values[field.key])} disabled={readonly} onToggle={() => set(field.key, !values[field.key])} />;
                }
                if (field.type === "hour") {
                  return (
                    <Field key={field.key} label={field.label} htmlFor={field.key} error={errors[field.key]} hint={field.hint}>
                      <select
                        id={field.key}
                        disabled={readonly}
                        value={String(values[field.key] ?? "-1")}
                        onChange={(e) => set(field.key, e.target.value)}
                        className="h-12 w-full rounded-2xl bg-[var(--surface-2)] px-3 text-[15px] text-[var(--text)] outline-none focus:ring-2 focus:ring-[var(--accent)] disabled:opacity-60"
                      >
                        <option value="-1">خاموش</option>
                        {Array.from({ length: 24 }, (_, h) => (
                          <option key={h} value={String(h)}>
                            {faNum(h)}:۰۰
                          </option>
                        ))}
                      </select>
                    </Field>
                  );
                }
                const secret = SECRET_KEYS.includes(field.key);
                const has = field.key === "proxyPassword" ? data.settings.hasProxyPassword : field.key === "apiHash" ? data.settings.hasApiHash : false;
                const rule = (NUMBER_RULES as Record<string, NumberRule>)[field.key];
                const range =
                  rule && !field.hint
                    ? `بین ${faNum(field.type === "seconds" ? rule.min / 1000 : rule.min)} و ${faNum(field.type === "seconds" ? rule.max / 1000 : rule.max)}`
                    : undefined;
                return (
                  <Field
                    key={field.key}
                    label={field.label}
                    htmlFor={field.key}
                    error={errors[field.key]}
                    hint={secret && has ? (clearPassword && field.key === "proxyPassword" ? "با ذخیره پاک می‌شود" : "ذخیره شده — برای تغییر مقدار جدید وارد کنید") : (field.hint ?? range)}
                  >
                    <div className="flex gap-2">
                      <Input
                        id={field.key}
                        type={field.type === "password" ? "password" : "text"}
                        inputMode={field.type === "number" || field.type === "seconds" ? (field.step || field.type === "seconds" ? "decimal" : "numeric") : undefined}
                        dir="ltr"
                        disabled={readonly || (field.key === "proxyPassword" && clearPassword)}
                        invalid={Boolean(errors[field.key])}
                        autoComplete="off"
                        placeholder={secret && has ? "••••••••" : undefined}
                        value={String(values[field.key] ?? "")}
                        onChange={(e) => set(field.key, e.target.value)}
                      />
                      {field.key === "proxyPassword" && has && !readonly && (
                        <Button variant={clearPassword ? "soft" : "ghost"} className="shrink-0" onClick={() => setClearPassword((v) => !v)}>
                          {clearPassword ? "نگه دار" : "پاک کن"}
                        </Button>
                      )}
                    </div>
                  </Field>
                );
              })}
            </Card>
          </div>
        ))}

      {readonly && <Notice tone="warn">فقط مدیر ارشد می‌تواند تنظیمات را تغییر دهد.</Notice>}

      <button
        type="button"
        onClick={() => {
          logout();
          window.Telegram?.WebApp?.close();
        }}
        className="press h-12 w-full rounded-2xl bg-[var(--surface)] text-sm font-medium text-[var(--danger)]"
      >
        خروج از پنل
      </button>

      {!readonly && data && dirty && (
        <StickyBar>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setValues(original);
                setClearPassword(false);
                setServerErrors({});
              }}
            >
              بازگردانی
            </Button>
            <Button loading={busy} disabled={hasErrors} className="flex-1 shadow-[0_8px_24px_rgba(0,0,0,0.25)]" onClick={() => void save()}>
              ذخیره {faNum(changed.length + (clearPassword ? 1 : 0))} تغییر
            </Button>
          </div>
        </StickyBar>
      )}
    </div>
  );
}

function NavRow({ href, title, hint }: { href: string; title: string; hint: string }) {
  return (
    <Link href={href} className="press flex items-center justify-between border-t border-[var(--line)] px-4 py-4 first:border-t-0">
      <div>
        <div className="font-medium">{title}</div>
        <div className="text-[12px] text-[var(--muted)]">{hint}</div>
      </div>
      <ChevronIcon />
    </Link>
  );
}

/** RTL switch: off = knob at the start (right), on = knob at the end (left) */
function Toggle({ label, hint, on, disabled, onToggle, card }: { label: string; hint?: string; on: boolean; disabled?: boolean; onToggle: () => void; card?: boolean }) {
  return (
    <div className={`flex items-start gap-3 ${card ? "rounded-3xl bg-[var(--surface)] px-4 py-4" : ""}`}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{label}</div>
        {hint && <p className="mt-1 text-[12px] leading-5 text-[var(--muted)]">{hint}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        disabled={disabled}
        onClick={onToggle}
        className={`press relative mt-0.5 h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-50 ${on ? "bg-[var(--accent)]" : "bg-[var(--surface-3)]"}`}
      >
        <span className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? "end-1" : "start-1"}`} />
      </button>
    </div>
  );
}
