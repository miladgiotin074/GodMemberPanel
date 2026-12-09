"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { invalidate, useApi } from "@/hooks/useApi";
import {
  Button,
  Card,
  ChevronIcon,
  Field,
  Input,
  ListSkeleton,
  Notice,
  SectionTitle,
  Skeleton,
  statusLabel,
  StickyBar,
} from "@/components/Shell";
import { toast } from "@/components/Toast";
import { faNum } from "@/lib/format";

type Settings = Record<string, string | number | boolean | null>;

type FieldDef = {
  key: string;
  label: string;
  type?: "number" | "text" | "password" | "toggle";
  hint?: string;
  min?: number;
  max?: number;
  step?: string;
};

const groups: Array<{ title: string; hint?: string; fields: FieldDef[] }> = [
  {
    title: "پروکسی SOCKS5",
    hint: "همه اتصال‌های MTProto اکانت‌ها از این پروکسی عبور می‌کنند.",
    fields: [
      { key: "proxyHost", label: "آدرس" },
      { key: "proxyPort", label: "پورت", type: "number", min: 1 },
      { key: "proxyUsername", label: "یوزرنیم (اختیاری)" },
      { key: "proxyPassword", label: "رمز (اختیاری)", type: "password" },
    ],
  },
  {
    title: "Telegram API",
    hint: "از my.telegram.org دریافت کنید.",
    fields: [
      { key: "apiId", label: "api_id", type: "number", min: 1 },
      { key: "apiHash", label: "api_hash", type: "password" },
    ],
  },
  {
    title: "سرعت دعوت",
    hint: "تأخیر بیشتر = ریسک فلود کمتر. زمان‌ها به میلی‌ثانیه (۱۰۰۰ = ۱ ثانیه).",
    fields: [
      { key: "inviteDelayMinMs", label: "حداقل فاصله بین دعوت‌ها", type: "number", min: 500 },
      { key: "inviteDelayMaxMs", label: "حداکثر فاصله بین دعوت‌ها", type: "number", min: 500 },
      { key: "joinDelayMs", label: "مکث قبل از عضویت در گروه", type: "number", min: 0 },
      { key: "leaveDelayMs", label: "مکث قبل از ترک گروه", type: "number", min: 0 },
      { key: "accountSwitchDelayMs", label: "مکث بین تعویض اکانت", type: "number", min: 0 },
    ],
  },
  {
    title: "سقف هر اکانت",
    hint: "همه سقف‌ها پنجره‌ی چرخان هستند: «۲۴ ساعت» یعنی ۲۴ ساعت گذشته از همین لحظه، نه از نیمه‌شب. اکانتی که به سقف برسد خودکار استراحت می‌کند و بعد از آزاد شدن سهمیه دوباره استفاده می‌شود.",
    fields: [
      {
        key: "maxAddsPerAccount24h",
        label: "سقف ادد موفق به گروه در ۲۴ ساعت",
        type: "number",
        min: 1,
        hint: "فقط کاربرانی که واقعاً به گروه اضافه شدند حساب می‌شوند.",
      },
      {
        key: "maxInvitesPerAccountPerDay",
        label: "سقف درخواست دعوت در ۲۴ ساعت",
        type: "number",
        min: 1,
        hint: "هر درخواست افزودن که به تلگرام رسید (موفق، حریم خصوصی، خطا).",
      },
      { key: "maxInvitesPerAccountPerHour", label: "سقف درخواست دعوت در ۱ ساعت", type: "number", min: 1 },
      {
        key: "maxJoinsPerAccount24h",
        label: "سقف عضویت در گروه در ۲۴ ساعت",
        type: "number",
        min: 1,
        hint: "عضویت زیاد در گروه‌ها ریسک محدودیت دارد؛ اکانتی که از قبل عضو گروه است شامل نمی‌شود.",
      },
    ],
  },
  {
    title: "اجرای سفارش",
    fields: [
      {
        key: "parallelAccountsPerOrder",
        label: "حداکثر اکانت هم‌زمان روی یک سفارش",
        type: "number",
        min: 1,
        max: 100,
        hint: "فقط به اندازه نیاز استفاده می‌شود: برای چند هدف یک اکانت کافی است؛ اکانت تا هدفی نگیرد وارد گروه نمی‌شود.",
      },
      { key: "maxAccountsPerOrder", label: "حداکثر کل اکانت‌های یک سفارش", type: "number", min: 1 },
      { key: "maxConcurrentAccountsGlobal", label: "حداکثر اکانت متصل هم‌زمان (کل سیستم)", type: "number", min: 1 },
      {
        key: "leaveAfterOrder",
        label: "ترک گروه بلافاصله بعد از کار",
        type: "toggle",
        hint: "هر اکانت همین که نوبتش تمام شود از گروه خارج می‌شود: کارش تمام شد، به سقف رسید، فلود یا خطا گرفت. اگر لازم شود بعداً دوباره عضو می‌شود (از سقف عضویت ۲۴ ساعته کم می‌شود). گروهی که اکانت از قبل عضوش بوده هیچ‌وقت ترک نمی‌شود.",
      },
    ],
  },
  {
    title: "مدیریت فلود",
    fields: [
      {
        key: "floodSleepThresholdSec",
        label: "آستانه خواب خودکار FloodWait (ثانیه)",
        type: "number",
        min: 0,
        hint: "فلودهای کوتاه‌تر از این مقدار با صبر خودکار رد می‌شوند؛ بلندترها اکانت را به استراحت می‌برند.",
      },
      { key: "floodCooldownMultiplier", label: "ضریب استراحت بعد از فلود", type: "number", min: 1, step: "0.1", hint: "مثلاً ۱.۵ یعنی ۵۰٪ بیشتر از زمان اعلامی تلگرام صبر شود." },
      { key: "peerFloodDisableHours", label: "ساعت استراحت بعد از PEER_FLOOD", type: "number", min: 1 },
      { key: "maxJoinRetries", label: "تعداد تلاش مجدد عضویت (خطای شبکه)", type: "number", min: 0 },
    ],
  },
];
const fields = groups.flatMap((group) => group.fields);
const SECRET_KEYS = ["proxyPassword", "apiHash"];

function validate(s: Settings) {
  const errors: Record<string, string> = {};
  for (const f of fields) {
    if (f.type !== "number") continue;
    const v = s[f.key];
    if (v === "" || v === null || v === undefined) {
      if (f.key !== "apiId") errors[f.key] = "مقدار لازم است";
      continue;
    }
    if (!Number.isFinite(Number(v))) errors[f.key] = "عدد معتبر وارد کنید";
    else if (f.min != null && Number(v) < f.min) errors[f.key] = `حداقل ${faNum(f.min)}`;
    else if (f.max != null && Number(v) > f.max) errors[f.key] = `حداکثر ${faNum(f.max)}`;
  }
  if (Number(s.inviteDelayMinMs) > Number(s.inviteDelayMaxMs)) errors.inviteDelayMaxMs = "باید از حداقل بیشتر یا برابر باشد";
  if (Number(s.maxInvitesPerAccountPerHour) > Number(s.maxInvitesPerAccountPerDay))
    errors.maxInvitesPerAccountPerDay = "باید از سقف ساعتی بیشتر یا برابر باشد";
  if (Number(s.proxyPort) > 65535) errors.proxyPort = "پورت نامعتبر";
  return errors;
}

export default function SettingsPage() {
  const { admin, logout } = useAuth();
  const { data, error, loading } = useApi<{ settings: Settings }>("/api/settings");
  const [original, setOriginal] = useState<Settings>({});
  const [settings, setSettings] = useState<Settings>({});
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!data) return;
    const s = { ...data.settings };
    // never show masked secrets as editable values
    for (const k of SECRET_KEYS) s[k] = "";
    setOriginal(s);
    setSettings(s);
  }, [data]);

  const readonly = admin?.role !== "SUPER_ADMIN";
  const errors = useMemo(() => validate(settings), [settings]);
  const changed = useMemo(() => fields.filter((f) => String(settings[f.key] ?? "") !== String(original[f.key] ?? "")).map((f) => f.key), [settings, original]);
  const dirty = changed.length > 0;
  const hasErrors = Object.keys(errors).length > 0;

  async function save() {
    if (hasErrors) {
      toast("چند مقدار نامعتبر است", "danger");
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, unknown> = {};
      const map: Record<string, string> = { proxyHost: "host", proxyPort: "port", proxyUsername: "username", proxyPassword: "password" };
      for (const key of changed) {
        const f = fields.find((x) => x.key === key)!;
        let value: unknown = settings[key];
        if (f.type === "number") value = Number(value);
        if (key === "proxyUsername") value = String(value || "").trim() || null;
        if (key === "apiHash" && !String(value).trim()) continue;
        body[map[key] || key] = value;
      }
      const res = await api<{ settings: Settings }>("/api/settings", { method: "PATCH", body });
      const s = { ...res.settings };
      for (const k of SECRET_KEYS) s[k] = "";
      setOriginal(s);
      setSettings(s);
      invalidate("/api/settings");
      invalidate("/api/dashboard");
      toast("تنظیمات ذخیره شد");
    } catch (e) {
      toast(e instanceof Error ? e.message : "ذخیره نشد", "danger");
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

      {!readonly && (
        <Link href="/admins" className="press flex items-center justify-between rounded-3xl bg-[var(--surface)] px-4 py-4">
          <div>
            <div className="font-medium">ادمین‌ها</div>
            <div className="text-[12px] text-[var(--muted)]">چه کسانی به پنل دسترسی دارند</div>
          </div>
          <ChevronIcon />
        </Link>
      )}

      {loading && !data && (
        <div className="space-y-3">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <ListSkeleton rows={4} />
        </div>
      )}
      {error && !data && <Notice tone="danger">{error}</Notice>}

      {data &&
        groups.map((group) => (
          <div key={group.title}>
            <SectionTitle
              action={
                group.title.startsWith("پروکسی") && !readonly ? (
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
              {group.fields.map((field) => {
                if (field.type === "toggle") {
                  const on = Boolean(settings[field.key]);
                  return (
                    <div key={field.key} className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium">{field.label}</div>
                        {field.hint && <p className="mt-1 text-[12px] leading-5 text-[var(--muted)]">{field.hint}</p>}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={on}
                        aria-label={field.label}
                        disabled={readonly}
                        onClick={() => setSettings((current) => ({ ...current, [field.key]: !on }))}
                        className={`press relative mt-0.5 h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-50 ${
                          on ? "bg-[var(--accent)]" : "bg-[var(--surface-2)]"
                        }`}
                      >
                        <span
                          className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? "right-1" : "right-6"}`}
                        />
                      </button>
                    </div>
                  );
                }
                const secret = SECRET_KEYS.includes(field.key);
                const has = field.key === "proxyPassword" ? data.settings.hasProxyPassword : field.key === "apiHash" ? data.settings.hasApiHash : false;
                return (
                  <Field
                    key={field.key}
                    label={field.label}
                    htmlFor={field.key}
                    error={errors[field.key]}
                    hint={secret && has ? "ذخیره شده — برای تغییر مقدار جدید وارد کنید" : field.hint}
                  >
                    <Input
                      id={field.key}
                      type={field.type === "password" ? "password" : field.type === "number" ? "number" : "text"}
                      inputMode={field.type === "number" ? (field.step ? "decimal" : "numeric") : undefined}
                      step={field.step}
                      dir="ltr"
                      disabled={readonly}
                      invalid={Boolean(errors[field.key])}
                      autoComplete="off"
                      placeholder={secret && has ? "••••••••" : undefined}
                      value={String(settings[field.key] ?? "")}
                      onChange={(e) => setSettings((current) => ({ ...current, [field.key]: e.target.value }))}
                    />
                  </Field>
                );
              })}
            </Card>
          </div>
        ))}

      {readonly && <Notice tone="warn">فقط سوپرادمین می‌تواند تنظیمات را تغییر دهد.</Notice>}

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
            <Button variant="ghost" disabled={busy} onClick={() => setSettings(original)}>
              بازگردانی
            </Button>
            <Button loading={busy} disabled={hasErrors} className="flex-1 shadow-[0_8px_24px_rgba(0,0,0,0.25)]" onClick={() => void save()}>
              ذخیره {faNum(changed.length)} تغییر
            </Button>
          </div>
        </StickyBar>
      )}
    </div>
  );
}
