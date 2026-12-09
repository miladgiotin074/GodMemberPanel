"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { Button, Card, Input, Label, TextArea } from "@/components/Shell";

export default function NewOrderPage() {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [groupLink, setGroupLink] = useState("");
  const [targetsText, setTargetsText] = useState("");
  const [maxAccounts, setMaxAccounts] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ order: { id: string } }>("/api/orders", {
        method: "POST",
        body: JSON.stringify({
          title: title || undefined,
          groupLink,
          targetsText,
          maxAccounts: maxAccounts ? Number(maxAccounts) : undefined,
        }),
      });
      router.push(`/orders/${res.order.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "خطا در ایجاد سفارش");
    } finally {
      setLoading(false);
    }
  }

  return (
    <Card>
      <h2 className="mb-4 text-lg font-semibold">سفارش جدید — دعوت به گروه</h2>
      <form onSubmit={onSubmit} className="space-y-4">
        <div>
          <Label>عنوان (اختیاری)</Label>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="کمپین فروردین" />
        </div>
        <div>
          <Label>لینک گروه (عمومی یا خصوصی)</Label>
          <Input
            required
            value={groupLink}
            onChange={(e) => setGroupLink(e.target.value)}
            placeholder="https://t.me/+xxxx یا https://t.me/groupname"
            dir="ltr"
          />
        </div>
        <div>
          <Label>لیست کاربران (یوزرنیم یا شماره — هر خط / جدا با فاصله یا کاما)</Label>
          <TextArea
            required
            rows={10}
            value={targetsText}
            onChange={(e) => setTargetsText(e.target.value)}
            placeholder={"@user1\n+98912...\nuser2"}
            dir="ltr"
          />
          <p className="mt-1 text-xs text-[var(--muted)]">
            می‌توانید متن را پیست کنید یا از فایل کپی کنید. فرمت: username و phone
          </p>
        </div>
        <div>
          <Label>حداکثر اکانت از استخر (اختیاری)</Label>
          <Input
            type="number"
            min={1}
            value={maxAccounts}
            onChange={(e) => setMaxAccounts(e.target.value)}
            placeholder="مثلاً 20"
            dir="ltr"
          />
        </div>
        {error && <div className="text-sm text-[var(--danger)]">{error}</div>}
        <Button type="submit" disabled={loading} className="w-full">
          {loading ? "در حال ایجاد…" : "ایجاد و اجرای سفارش"}
        </Button>
      </form>
    </Card>
  );
}
