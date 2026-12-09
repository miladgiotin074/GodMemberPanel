"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { parseTargets } from "@gmp/shared";
import { api } from "@/lib/api";
import { Button, Card, faNum, Input, Label, Notice, StickyBar, TextArea } from "@/components/Shell";

export default function NewOrderPage() {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [groupLink, setGroupLink] = useState("");
  const [targetsText, setTargetsText] = useState("");
  const [maxAccounts, setMaxAccounts] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsed = useMemo(() => parseTargets(targetsText), [targetsText]);
  const phones = parsed.filter((item) => item.kind === "PHONE").length;
  const users = parsed.filter((item) => item.kind === "USERNAME").length;
  const hasText = targetsText.trim().length > 0;
  const canSubmit = groupLink.trim().length >= 3 && parsed.length > 0 && !loading;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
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
    <form onSubmit={onSubmit} className="space-y-3 pt-3">
      <Card className="space-y-3 p-4">
        <div>
          <Label>عنوان</Label>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="مثلاً کمپین امروز" />
        </div>
        <div>
          <Label>لینک گروه</Label>
          <Input
            required
            value={groupLink}
            onChange={(e) => setGroupLink(e.target.value)}
            placeholder="t.me/+invite یا t.me/group"
            dir="ltr"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
          />
        </div>
      </Card>

      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <Label>لیست هدف</Label>
          <span className="rounded-full bg-[var(--accent-dim)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent)]">
            {faNum(parsed.length)} مورد
          </span>
        </div>
        <p className="text-[12px] leading-5 text-[var(--muted)]">
          هر خط یک یوزرنیم یا شماره. ویرگول و فاصله هم جداکننده است.
          {parsed.length > 0 && ` ${faNum(users)} یوزرنیم و ${faNum(phones)} شماره شناسایی شد.`}
        </p>
        <TextArea
          required
          rows={8}
          value={targetsText}
          onChange={(e) => setTargetsText(e.target.value)}
          placeholder={"@user1\n+98912...\nuser2"}
          dir="ltr"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <div>
          <Label>حداکثر اکانت از استخر</Label>
          <Input
            type="number"
            min={1}
            inputMode="numeric"
            value={maxAccounts}
            onChange={(e) => setMaxAccounts(e.target.value)}
            placeholder="خالی = پیش‌فرض تنظیمات"
            dir="ltr"
          />
        </div>
      </Card>

      {hasText && parsed.length === 0 && (
        <Notice tone="warn">یوزرنیم یا شماره معتبری در متن پیدا نشد.</Notice>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      <StickyBar>
        <Button type="submit" disabled={!canSubmit} className="w-full shadow-[0_8px_24px_rgba(0,0,0,0.25)]">
          {loading ? "در حال ساخت…" : "شروع سفارش"}
        </Button>
      </StickyBar>
    </form>
  );
}
