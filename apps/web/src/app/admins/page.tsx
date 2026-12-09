"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { Badge, Button, Card, Empty, Input, Label, ListSkeleton, Notice } from "@/components/Shell";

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
  const [loading, setLoading] = useState(true);

  async function load() {
    const res = await api<{ admins: Admin[] }>("/api/admins");
    setAdmins(res.admins);
  }

  useEffect(() => {
    if (me?.role !== "SUPER_ADMIN") {
      setLoading(false);
      return;
    }
    load()
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [me]);

  if (me?.role !== "SUPER_ADMIN") {
    return (
      <div className="pt-3">
        <Empty title="دسترسی ندارید" hint="فقط سوپرادمین می‌تواند ادمین اضافه کند." />
      </div>
    );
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

  async function toggle(admin: Admin) {
    try {
      await api(`/api/admins/${admin.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: !admin.isActive }),
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "error");
    }
  }

  return (
    <div className="space-y-3 pt-3">
      <Card className="space-y-3 p-4">
        <div>
          <Label>آیدی عددی تلگرام</Label>
          <Input value={telegramId} onChange={(e) => setTelegramId(e.target.value)} dir="ltr" inputMode="numeric" />
        </div>
        <div>
          <Label>یوزرنیم</Label>
          <Input value={username} onChange={(e) => setUsername(e.target.value)} dir="ltr" autoCapitalize="none" />
        </div>
        <Button disabled={!telegramId.trim()} className="w-full" onClick={() => void add()}>
          افزودن ادمین
        </Button>
        {error && <Notice tone="danger">{error}</Notice>}
      </Card>

      {loading && <ListSkeleton rows={3} />}
      {!loading && !admins.length && <Empty title="ادمینی نیست" />}
      {!loading && !!admins.length && (
        <Card>
          {admins.map((admin, i) => (
            <div
              key={admin.id}
              className={`flex items-center justify-between gap-3 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-dim)] text-sm font-semibold text-[var(--accent)]">
                  {(admin.displayName || admin.username || admin.telegramId).slice(0, 1)}
                </div>
                <div className="min-w-0">
                  <div className="truncate font-medium">{admin.displayName || admin.username || admin.telegramId}</div>
                  <div className="truncate text-[12px] text-[var(--muted)]" dir="ltr">
                    {admin.telegramId}
                    {admin.username ? ` @${admin.username}` : ""}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2">
                <Badge tone={admin.isActive ? "ACTIVE" : "DISABLED"}>{admin.role}</Badge>
                {admin.id !== me?.id && (
                  <Button variant="ghost" className="px-3" onClick={() => void toggle(admin)}>
                    {admin.isActive ? "خاموش" : "روشن"}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
