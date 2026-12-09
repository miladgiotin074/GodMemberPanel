"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Button, Card, Input, Label } from "@/components/Shell";

type Admin = {
  id: string;
  telegramId: string;
  username: string | null;
  displayName: string | null;
  role: string;
  isActive: boolean;
};

export default function AdminsPage() {
  const { admin: me } = useAuth();
  const [admins, setAdmins] = useState<Admin[]>([]);
  const [telegramId, setTelegramId] = useState("");
  const [username, setUsername] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function load() {
    const res = await api<{ admins: Admin[] }>("/api/admins");
    setAdmins(res.admins);
  }

  useEffect(() => {
    if (me?.role !== "SUPER_ADMIN") return;
    load().catch((e) => setError(e.message));
  }, [me]);

  if (me?.role !== "SUPER_ADMIN") {
    return <Card className="text-[var(--muted)]">فقط سوپرادمین به این بخش دسترسی دارد.</Card>;
  }

  async function add() {
    setError(null);
    try {
      await api("/api/admins", {
        method: "POST",
        body: JSON.stringify({ telegramId, username: username || undefined, role: "ADMIN" }),
      });
      setTelegramId("");
      setUsername("");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    }
  }

  async function toggle(a: Admin) {
    await api(`/api/admins/${a.id}`, {
      method: "PATCH",
      body: JSON.stringify({ isActive: !a.isActive }),
    });
    await load();
  }

  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-3 text-lg font-semibold">افزودن ادمین</h2>
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <Label>Telegram User ID</Label>
            <Input value={telegramId} onChange={(e) => setTelegramId(e.target.value)} dir="ltr" />
          </div>
          <div>
            <Label>Username (اختیاری)</Label>
            <Input value={username} onChange={(e) => setUsername(e.target.value)} dir="ltr" />
          </div>
        </div>
        <div className="mt-3">
          <Button disabled={!telegramId} onClick={() => void add()}>
            افزودن
          </Button>
        </div>
        {error && <div className="mt-2 text-sm text-[var(--danger)]">{error}</div>}
      </Card>

      <Card>
        <div className="space-y-2">
          {admins.map((a) => (
            <div
              key={a.id}
              className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--bg-soft)] px-3 py-3"
            >
              <div>
                <div className="font-medium">{a.displayName || a.username || a.telegramId}</div>
                <div className="text-xs text-[var(--muted)]" dir="ltr">
                  {a.telegramId} {a.username ? `@${a.username}` : ""}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={a.isActive ? "ACTIVE" : "DISABLED"}>{a.role}</Badge>
                {a.id !== me?.id && (
                  <Button variant="ghost" onClick={() => void toggle(a)}>
                    {a.isActive ? "غیرفعال" : "فعال"}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
