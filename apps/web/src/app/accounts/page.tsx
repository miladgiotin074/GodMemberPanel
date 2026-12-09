"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { Badge, Button, Card, Input, Label, TextArea } from "@/components/Shell";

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
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    const res = await api<{ accounts: Account[]; stats: Record<string, number> }>("/api/accounts");
    setAccounts(res.accounts);
    setStats(res.stats);
  }

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, []);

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
      setMessage("اکانت اضافه شد و health-check در صف قرار گرفت");
      await load();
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
      setMessage(`${res.imported} اکانت ایمپورت شد`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  async function health(id: string) {
    try {
      await api(`/api/accounts/${id}/health`, { method: "POST" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "health failed");
    }
  }

  async function toggleDisable(a: Account) {
    await api(`/api/accounts/${a.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: a.status === "DISABLED" ? "ACTIVE" : "DISABLED" }),
    });
    await load();
  }

  async function remove(id: string) {
    if (!confirm("حذف این اکانت؟")) return;
    await api(`/api/accounts/${id}`, { method: "DELETE" });
    await load();
  }

  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-3 text-lg font-semibold">افزودن اکانت</h2>
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <Label>شماره (اختیاری)</Label>
            <Input value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" />
          </div>
          <div>
            <Label>Session String</Label>
            <Input value={session} onChange={(e) => setSession(e.target.value)} dir="ltr" />
          </div>
        </div>
        <div className="mt-3">
          <Button disabled={busy || !session} onClick={() => void addOne()}>
            افزودن
          </Button>
        </div>
      </Card>

      <Card>
        <h2 className="mb-2 text-lg font-semibold">ایمپورت گروهی</h2>
        <p className="mb-2 text-xs text-[var(--muted)]">
          هر خط: <code dir="ltr">session</code> یا <code dir="ltr">phone|session</code> یا{" "}
          <code dir="ltr">label|phone|session</code>
        </p>
        <TextArea
          rows={6}
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          dir="ltr"
          placeholder="+98912...|1BVtsO..."
        />
        <div className="mt-3">
          <Button disabled={busy || !importText.trim()} onClick={() => void bulkImport()}>
            ایمپورت
          </Button>
        </div>
      </Card>

      {(message || error) && (
        <Card className={error ? "text-[var(--danger)]" : "text-[var(--ok)]"}>
          {error || message}
        </Card>
      )}

      <Card>
        <div className="mb-3 flex flex-wrap gap-2 text-xs text-[var(--muted)]">
          {Object.entries(stats).map(([k, v]) => (
            <span key={k} className="rounded-lg border border-[var(--line)] px-2 py-1">
              {k}: {v}
            </span>
          ))}
        </div>
        <div className="space-y-2">
          {accounts.map((a) => (
            <div
              key={a.id}
              className="rounded-xl border border-[var(--line)] bg-[var(--bg-soft)] p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="font-medium">
                    {a.label || a.phone || a.username || a.id.slice(0, 8)}
                  </div>
                  <div className="text-xs text-[var(--muted)]" dir="ltr">
                    {a.phone} {a.username ? `@${a.username}` : ""}
                  </div>
                  <div className="mt-1 text-xs text-[var(--muted)]">
                    امروز {a.invitesToday} · ساعت {a.invitesHour} · موفق {a.successCount} · خطا{" "}
                    {a.failCount}
                  </div>
                  {a.statusReason && (
                    <div className="mt-1 text-xs text-[var(--warn)]">{a.statusReason}</div>
                  )}
                </div>
                <Badge tone={a.status}>{a.status}</Badge>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="ghost" onClick={() => void health(a.id)}>
                  Health
                </Button>
                <Button variant="ghost" onClick={() => void toggleDisable(a)}>
                  {a.status === "DISABLED" ? "فعال‌سازی" : "غیرفعال"}
                </Button>
                <Button variant="danger" onClick={() => void remove(a.id)}>
                  حذف
                </Button>
              </div>
            </div>
          ))}
          {!accounts.length && (
            <div className="text-sm text-[var(--muted)]">هنوز اکانتی اضافه نشده.</div>
          )}
        </div>
      </Card>
    </div>
  );
}
