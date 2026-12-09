"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { Button, Card, Input, Label } from "@/components/Shell";

type Settings = Record<string, string | number | boolean | null>;

const fields: Array<{ key: string; label: string; type?: string }> = [
  { key: "proxyHost", label: "آدرس پروکسی SOCKS5" },
  { key: "proxyPort", label: "پورت پروکسی", type: "number" },
  { key: "proxyUsername", label: "یوزرنیم پروکسی (اختیاری)" },
  { key: "proxyPassword", label: "پسورد پروکسی (اختیاری)" },
  { key: "apiId", label: "Telegram api_id", type: "number" },
  { key: "apiHash", label: "Telegram api_hash" },
  { key: "inviteDelayMinMs", label: "حداقل تأخیر دعوت (ms)", type: "number" },
  { key: "inviteDelayMaxMs", label: "حداکثر تأخیر دعوت (ms)", type: "number" },
  { key: "joinDelayMs", label: "تأخیر بعد از Join (ms)", type: "number" },
  { key: "leaveDelayMs", label: "تأخیر قبل از Leave (ms)", type: "number" },
  { key: "accountSwitchDelayMs", label: "تأخیر تعویض اکانت (ms)", type: "number" },
  { key: "maxInvitesPerAccountPerHour", label: "حداکثر دعوت/ساعت هر اکانت", type: "number" },
  { key: "maxInvitesPerAccountPerDay", label: "حداکثر دعوت/روز هر اکانت", type: "number" },
  { key: "maxConcurrentAccountsGlobal", label: "حداکثر اتصال همزمان", type: "number" },
  { key: "maxAccountsPerOrder", label: "حداکثر اکانت در هر سفارش", type: "number" },
  { key: "floodSleepThresholdSec", label: "آستانه auto-sleep برای FloodWait (ثانیه)", type: "number" },
  { key: "floodCooldownMultiplier", label: "ضریب کول‌داون Flood", type: "number" },
  { key: "peerFloodDisableHours", label: "ساعات غیرفعال بعد از PEER_FLOOD", type: "number" },
  { key: "maxJoinRetries", label: "حداکثر تلاش Join", type: "number" },
];

export default function SettingsPage() {
  const { admin } = useAuth();
  const [settings, setSettings] = useState<Settings>({});
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ settings: Settings }>("/api/settings")
      .then((d) => setSettings(d.settings))
      .catch((e) => setError(e.message));
  }, []);

  async function save() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const body: Record<string, unknown> = {
        host: settings.proxyHost,
        port: settings.proxyPort,
        username: settings.proxyUsername,
        password: settings.proxyPassword === "********" ? undefined : settings.proxyPassword,
        apiId: settings.apiId,
        apiHash:
          typeof settings.apiHash === "string" && settings.apiHash.includes("…")
            ? undefined
            : settings.apiHash,
      };
      for (const f of fields) {
        if (
          [
            "proxyHost",
            "proxyPort",
            "proxyUsername",
            "proxyPassword",
            "apiId",
            "apiHash",
          ].includes(f.key)
        )
          continue;
        body[f.key] = settings[f.key];
      }
      const res = await api<{ settings: Settings }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      setSettings(res.settings);
      setMessage("تنظیمات ذخیره شد");
    } catch (e) {
      setError(e instanceof Error ? e.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  const readonly = admin?.role !== "SUPER_ADMIN";

  return (
    <Card>
      <h2 className="mb-1 text-lg font-semibold">تنظیمات</h2>
      <p className="mb-4 text-xs text-[var(--muted)]">
        تمام ترافیک MTProto از طریق پروکسی SOCKS5 ارسال می‌شود. پارامترهای ضد محدودیت برای مصرف تجاری
        قابل تنظیم‌اند.
      </p>

      <div className="grid gap-3 md:grid-cols-2">
        {fields.map((f) => (
          <div key={f.key}>
            <Label>{f.label}</Label>
            <Input
              type={f.type || "text"}
              dir="ltr"
              disabled={readonly}
              value={String(settings[f.key] ?? "")}
              onChange={(e) =>
                setSettings((s) => ({
                  ...s,
                  [f.key]: f.type === "number" ? Number(e.target.value) : e.target.value,
                }))
              }
            />
          </div>
        ))}
      </div>

      {readonly && (
        <div className="mt-3 text-sm text-[var(--warn)]">فقط SUPER_ADMIN می‌تواند تنظیمات را تغییر دهد.</div>
      )}
      {message && <div className="mt-3 text-sm text-[var(--ok)]">{message}</div>}
      {error && <div className="mt-3 text-sm text-[var(--danger)]">{error}</div>}

      {!readonly && (
        <div className="mt-4">
          <Button disabled={busy} onClick={() => void save()}>
            ذخیره تنظیمات
          </Button>
        </div>
      )}
    </Card>
  );
}
