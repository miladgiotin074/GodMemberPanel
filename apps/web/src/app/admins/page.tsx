"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";
import { useApi } from "@/hooks/useApi";
import { Badge, Button, Card, Dialog, Empty, Field, Input, ListSkeleton, Notice, SectionTitle, Sheet, SheetAction } from "@/components/Shell";
import { toast } from "@/components/Toast";
import { toEnDigits } from "@/lib/format";

type Admin = {
  id: string;
  telegramId: string;
  username: string | null;
  displayName: string | null;
  role: string;
  isActive: boolean;
  notify: boolean;
  /** Defined in the server .env: always an active super admin */
  envLocked: boolean;
};

export default function AdminsPage() {
  const { admin: me } = useAuth();
  const isSuper = me?.role === "SUPER_ADMIN";
  const { data, error, loading, reload } = useApi<{ admins: Admin[] }>(isSuper ? "/api/admins" : null);
  const [telegramId, setTelegramId] = useState("");
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Admin | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Admin | null>(null);

  if (!isSuper) {
    return (
      <div className="pt-3">
        <Empty title="دسترسی ندارید" hint="فقط سوپرادمین می‌تواند ادمین‌ها را مدیریت کند." />
      </div>
    );
  }

  // Persian / Arabic digits are fine too
  const idValid = /^\d{3,20}$/.test(toEnDigits(telegramId).trim());

  async function run(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await fn();
      toast(ok);
      setSheet(null);
      await reload();
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : "انجام نشد", "danger");
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    const ok = await run(
      "add",
      () => api("/api/admins", { method: "POST", body: { telegramId: toEnDigits(telegramId).trim(), username: username.trim() || undefined, role: "ADMIN" } }),
      "ادمین اضافه شد",
    );
    if (ok) {
      setTelegramId("");
      setUsername("");
    }
  }

  const admins = data?.admins || [];

  return (
    <div className="space-y-4 pt-3">
      <Card className="space-y-4 p-4">
        <div className="text-sm font-semibold">افزودن ادمین</div>
        <Field
          label="آیدی عددی تلگرام"
          htmlFor="tgid"
          error={telegramId && !idValid ? "فقط عدد — آیدی را از @userinfobot بگیرید" : undefined}
          hint="کاربر با /start در ربات هم آیدی خود را می‌بیند"
        >
          <Input id="tgid" value={telegramId} onChange={(e) => setTelegramId(e.target.value)} dir="ltr" inputMode="numeric" invalid={Boolean(telegramId && !idValid)} />
        </Field>
        <Field label="یوزرنیم (اختیاری)" htmlFor="uname">
          <Input id="uname" value={username} onChange={(e) => setUsername(e.target.value)} dir="ltr" autoCapitalize="none" placeholder="@username" />
        </Field>
        <Button disabled={!idValid} loading={busy === "add"} className="w-full" onClick={() => void add()}>
          افزودن ادمین
        </Button>
      </Card>

      <div>
        <SectionTitle>ادمین‌ها</SectionTitle>
        {error && !data && <Notice tone="danger">{error}</Notice>}
        {loading && !data && <ListSkeleton rows={3} />}
        {data && !admins.length && <Empty title="ادمینی نیست" />}
        {!!admins.length && (
          <Card>
            {admins.map((admin, i) => {
              const self = admin.id === me?.id;
              return (
                <button
                  type="button"
                  key={admin.id}
                  disabled={self}
                  onClick={() => setSheet(admin)}
                  className={`press flex w-full items-center justify-between gap-3 px-4 py-3 text-right disabled:cursor-default ${i > 0 ? "border-t border-[var(--line)]" : ""} ${admin.isActive ? "" : "opacity-60"}`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-dim)] text-sm font-semibold text-[var(--accent)]">
                      {(admin.displayName || admin.username || admin.telegramId).slice(0, 1).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate font-medium" dir="auto">
                        {admin.displayName || admin.username || admin.telegramId}
                        {self && <span className="text-[12px] font-normal text-[var(--muted)]"> (شما)</span>}
                      </div>
                      <div className="truncate text-[12px] text-[var(--muted)]" dir="ltr">
                        {admin.telegramId}
                        {admin.username ? ` · @${admin.username}` : ""}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <Badge tone={admin.role}>{admin.role}</Badge>
                    {!admin.isActive && <span className="text-[11px] text-[var(--muted)]">غیرفعال</span>}
                    {admin.envLocked && <span className="text-[11px] text-[var(--muted)]">از ‎.env سرور</span>}
                    {!admin.notify && <span className="text-[11px] text-[var(--muted)]">اعلان خاموش</span>}
                  </div>
                </button>
              );
            })}
          </Card>
        )}
      </div>

      <Sheet open={!!sheet} title={sheet ? sheet.displayName || sheet.username || sheet.telegramId : ""} onClose={() => setSheet(null)}>
        {sheet && (
          <div className="overflow-hidden rounded-2xl bg-[var(--surface)]">
            {sheet.envLocked && (
              <div className="px-4 py-3 text-[12px] leading-5 text-[var(--muted)]">
                این ادمین در فایل ‎.env سرور (ADMIN_TELEGRAM_IDS) تعریف شده و همیشه مدیر ارشد فعال است. برای تغییر، آن فایل را روی سرور ویرایش کنید.
              </div>
            )}
            <SheetAction
              disabled={!!busy}
              onClick={() =>
                void run(
                  "notify",
                  () => api(`/api/admins/${sheet.id}`, { method: "PATCH", body: { notify: !sheet.notify } }),
                  sheet.notify ? "اعلان‌های ربات برای این ادمین خاموش شد" : "اعلان‌های ربات برای این ادمین روشن شد",
                )
              }
            >
              {sheet.notify ? "خاموش کردن اعلان‌های ربات" : "روشن کردن اعلان‌های ربات"}
            </SheetAction>
            {!sheet.envLocked && <SheetAction
              disabled={!!busy}
              onClick={() =>
                void run(
                  "toggle",
                  () => api(`/api/admins/${sheet.id}`, { method: "PATCH", body: { isActive: !sheet.isActive } }),
                  sheet.isActive ? "دسترسی قطع شد" : "دسترسی فعال شد",
                )
              }
              hint={sheet.isActive ? "دسترسی فوراً قطع می‌شود" : undefined}
            >
              {sheet.isActive ? "غیرفعال کردن" : "فعال کردن"}
            </SheetAction>}
            {!sheet.envLocked && <SheetAction
              disabled={!!busy}
              onClick={() =>
                void run(
                  "role",
                  () =>
                    api(`/api/admins/${sheet.id}`, {
                      method: "PATCH",
                      body: { role: sheet.role === "SUPER_ADMIN" ? "ADMIN" : "SUPER_ADMIN" },
                    }),
                  "نقش تغییر کرد",
                )
              }
              hint={sheet.role === "SUPER_ADMIN" ? "دیگر نمی‌تواند تنظیمات و ادمین‌ها را تغییر دهد" : "به تنظیمات و ادمین‌ها دسترسی کامل می‌گیرد"}
            >
              {sheet.role === "SUPER_ADMIN" ? "تبدیل به ادمین عادی" : "ارتقا به مدیر ارشد"}
            </SheetAction>}
            {!sheet.envLocked && <SheetAction
              danger
              disabled={!!busy}
              onClick={() => {
                setPendingDelete(sheet);
                setSheet(null);
              }}
            >
              حذف ادمین
            </SheetAction>}
          </div>
        )}
      </Sheet>

      <Dialog
        open={!!pendingDelete}
        title="حذف ادمین؟"
        text="این شخص دیگر به پنل و ربات دسترسی نخواهد داشت."
        confirmLabel="حذف"
        danger
        busy={busy === "delete"}
        onClose={() => setPendingDelete(null)}
        onConfirm={() =>
          pendingDelete &&
          void run("delete", () => api(`/api/admins/${pendingDelete.id}`, { method: "DELETE" }), "ادمین حذف شد").then(() => setPendingDelete(null))
        }
      />
    </div>
  );
}
