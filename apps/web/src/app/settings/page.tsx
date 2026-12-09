"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { Button, Card, Input, Label, ListSkeleton, Notice, SectionTitle, Skeleton, statusLabel, StickyBar } from "@/components/Shell";

type Settings = Record<string, string | number | boolean | null>;

const groups: Array<{ title: string; fields: Array<{ key: string; label: string; type?: string }> }> = [
  {
    title: "پروکسی MTProto",
    fields: [
      { key: "proxyHost", label: "آدرس SOCKS5" },
      { key: "proxyPort", label: "پورت", type: "number" },
      { key: "proxyUsername", label: "یوزرنیم" },
      { key: "proxyPassword", label: "رمز" },
    ],
  },
  {
    title: "Telegram API",
    fields: [
      { key: "apiId", label: "api_id", type: "number" },
      { key: "apiHash", label: "api_hash" },
    ],
  },
  {
    title: "سرعت و محدودیت",
    fields: [
      { key: "inviteDelayMinMs", label: "حداقل تأخیر دعوت (ms)", type: "number" },
      { key: "inviteDelayMaxMs", label: "حداکثر تأخیر دعوت (ms)", type: "number" },
      { key: "joinDelayMs", label: "تأخیر Join", type: "number" },
      { key: "leaveDelayMs", label: "تأخیر Leave", type: "number" },
      { key: "accountSwitchDelayMs", label: "تأخیر تعویض اکانت", type: "number" },
      { key: "maxInvitesPerAccountPerHour", label: "سقف ساعتی هر اکانت", type: "number" },
      { key: "maxInvitesPerAccountPerDay", label: "سقف روزانه هر اکانت", type: "number" },
      { key: "maxConcurrentAccountsGlobal", label: "اتصال همزمان", type: "number" },
      { key: "maxAccountsPerOrder", label: "اکانت در هر سفارش", type: "number" },
      { key: "floodSleepThresholdSec", label: "آستانه FloodWait (ثانیه)", type: "number" },
      { key: "floodCooldownMultiplier", label: "ضریب کول‌داون", type: "number" },
      { key: "peerFloodDisableHours", label: "ساعت استراحت PEER_FLOOD", type: "number" },
      { key: "maxJoinRetries", label: "تلاش Join", type: "number" },
    ],
  },
];
const fields = groups.flatMap((group) => group.fields);

export default function SettingsPage() {
  const { admin } = useAuth();
  const [settings, setSettings] = useState<Settings>({});
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api<{ settings: Settings }>("/api/settings")
      .then((d) => setSettings(d.settings))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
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
      for (const field of fields) {
        if (["proxyHost", "proxyPort", "proxyUsername", "proxyPassword", "apiId", "apiHash"].includes(field.key)) {
          continue;
        }
        const value = settings[field.key];
        if (value === "" || value === null || Number.isNaN(value)) continue;
        body[field.key] = value;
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
    <div className="space-y-4 pt-3">
      <Card className="flex items-center gap-3 px-4 py-4">
        <div className="grid h-12 w-12 place-items-center rounded-2xl bg-[var(--accent)] text-base font-bold text-[var(--on-accent)]">
          {(admin?.displayName || admin?.username || "A").slice(0, 1)}
        </div>
        <div className="min-w-0">
          <div className="truncate font-semibold">{admin?.displayName || admin?.username || admin?.telegramId}</div>
          <div className="text-[12px] text-[var(--muted)]">{statusLabel[admin?.role || ""] || admin?.role}</div>
        </div>
      </Card>

      <Link href="/admins" className="press flex items-center justify-between rounded-3xl bg-[var(--surface)] px-4 py-4">
        <div>
          <div className="font-medium">ادمین‌ها</div>
          <div className="text-[12px] text-[var(--muted)]">چه کسانی به پنل دسترسی دارند</div>
        </div>
        <ChevronIcon />
      </Link>

      {loading && (
        <div className="space-y-3">
          <Skeleton className="h-6 w-28 rounded-lg" />
          <ListSkeleton rows={4} />
        </div>
      )}

      {!loading &&
        groups.map((group) => (
          <div key={group.title}>
            <SectionTitle>{group.title}</SectionTitle>
            <Card className="space-y-3 p-4">
              {group.fields.map((field) => (
                <div key={field.key}>
                  <Label>{field.label}</Label>
                  <Input
                    type={field.key === "proxyPassword" ? "password" : field.type || "text"}
                    inputMode={field.type === "number" ? "decimal" : undefined}
                    dir="ltr"
                    disabled={readonly}
                    autoComplete="off"
                    value={String(settings[field.key] ?? "")}
                    onChange={(e) =>
                      setSettings((current) => ({
                        ...current,
                        [field.key]:
                          field.type === "number"
                            ? e.target.value === ""
                              ? ""
                              : Number(e.target.value)
                            : e.target.value,
                      }))
                    }
                  />
                </div>
              ))}
            </Card>
          </div>
        ))}

      {readonly && <Notice tone="warn">فقط سوپرادمین می‌تواند ذخیره کند.</Notice>}
      {message && <Notice>{message}</Notice>}
      {error && <Notice tone="danger">{error}</Notice>}
      {!readonly && !loading && (
        <StickyBar>
          <Button disabled={busy} className="w-full" onClick={() => void save()}>
            {busy ? "در حال ذخیره…" : "ذخیره تنظیمات"}
          </Button>
        </StickyBar>
      )}
    </div>
  );
}

function ChevronIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="text-[var(--muted)]">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}
