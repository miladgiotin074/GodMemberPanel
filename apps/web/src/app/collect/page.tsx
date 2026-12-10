"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { isValidGroupLink } from "@gmp/shared/parse";
import { COLLECTION_STATUS_FA } from "@gmp/shared/messages-fa";
import { api, ApiError } from "@/lib/api";
import { invalidate, useApi } from "@/hooks/useApi";
import { Badge, Button, Card, Empty, Field, Input, ListSkeleton, Notice, SectionTitle, Segmented, Stat } from "@/components/Shell";
import { toast } from "@/components/Toast";
import { faNum, parseNum, relativeTime } from "@/lib/format";

type CollectionRow = {
  id: string;
  groupLink: string;
  groupTitle: string | null;
  status: string;
  activeDays: number;
  maxMessages: number;
  maxUsers: number | null;
  scannedMessages: number;
  seenUsers: number;
  collected: number;
  duplicates: number;
  unused?: number;
  errorMessage: string | null;
  note: string | null;
  createdAt: string;
};

const LIVE = ["QUEUED", "RUNNING"];

export default function CollectPage() {
  const router = useRouter();
  const [link, setLink] = useState("");
  const [days, setDays] = useState<"3" | "7" | "30">("7");
  const [maxMessages, setMaxMessages] = useState("5000");
  const [maxUsers, setMaxUsers] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const { data: stats } = useApi<{ unused: number; total: number; used: number; accountsAvailable: number }>("/api/collections/stats", { refreshMs: 15_000 });
  const { data, error, loading, reload } = useApi<{ collections: CollectionRow[]; nextCursor: string | null }>("/api/collections", {
    refreshMs: (d) => (d?.collections.some((c) => LIVE.includes(c.status)) ? 4_000 : 30_000),
  });

  const linkOk = isValidGroupLink(link);
  const msgs = parseNum(maxMessages);
  const msgsOk = Number.isInteger(msgs) && msgs >= 100 && msgs <= 100_000;
  const usersN = maxUsers ? parseNum(maxUsers) : null;
  const usersOk = usersN == null || (Number.isInteger(usersN) && usersN >= 1 && usersN <= 100_000);

  async function start() {
    setTouched(true);
    if (!linkOk || !msgsOk || !usersOk) return;
    setBusy(true);
    try {
      const res = await api<{ collection: { id: string } }>("/api/collections", {
        method: "POST",
        body: { groupLink: link.trim(), activeDays: Number(days), maxMessages: msgs, maxUsers: usersN },
      });
      invalidate("/api/collections");
      toast("جمع‌آوری شروع شد");
      router.push(`/collect/${res.collection.id}`);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "شروع نشد", "danger");
    } finally {
      setBusy(false);
    }
  }

  const rows = data?.collections ?? [];
  return (
    <div className="space-y-4 pt-3">
      <p className="px-1 text-[12px] leading-6 text-[var(--muted)]">
        یک اکانت عضو گروه می‌شود، تاریخچه چت را می‌خواند و کاربرانی را نگه می‌دارد که یوزرنیم دارند، ادمین و ربات نیستند و به‌تازگی آنلاین بوده‌اند؛ بعد از پایان یا توقف از گروه خارج
        می‌شود. هر کاربر فقط یک بار در کل سیستم ذخیره می‌شود و کسانی که قبلاً در سفارشی بوده‌اند یا در لیست سیاه هستند کنار گذاشته می‌شوند. لینک را می‌توانید به ربات هم بفرستید.
      </p>

      {stats && (
        <div className="grid grid-cols-3 gap-2">
          <Stat label="آماده سفارش" value={stats.unused} tone="ok" />
          <Stat label="استفاده‌شده" value={stats.used} />
          <Stat label="اکانت آزاد" value={stats.accountsAvailable} tone={stats.accountsAvailable ? "default" : "warn"} />
        </div>
      )}
      {stats && stats.unused > 0 && (
        <Link href="/orders/new?collection=all" className="block">
          <Button className="w-full" variant="soft">
            ساخت سفارش با {faNum(stats.unused)} یوزرنیم آماده
          </Button>
        </Link>
      )}

      <div>
        <SectionTitle>جمع‌آوری جدید</SectionTitle>
        <Card className="space-y-4 p-4">
          <Field label="لینک گروه" htmlFor="c-link" error={touched && link && !linkOk ? "لینک معتبر نیست (t.me/+… ، t.me/name یا ‎@name)" : undefined} hint="گروه خصوصی یا عمومی">
            <Input
              id="c-link"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              onBlur={() => setTouched(true)}
              dir="ltr"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://t.me/+AbCdEf…"
            />
          </Field>
          <Field label="فقط کاربرانی که آخرین بازدیدشان">
            <Segmented
              value={days}
              onChange={setDays}
              options={[
                { id: "3", label: "۳ روز اخیر" },
                { id: "7", label: "هفته اخیر" },
                { id: "30", label: "ماه اخیر" },
              ]}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="حداکثر پیام برای خواندن" htmlFor="c-msgs" error={touched && !msgsOk ? "بین ۱۰۰ و ۱۰۰٬۰۰۰" : undefined}>
              <Input id="c-msgs" inputMode="numeric" value={maxMessages} onChange={(e) => setMaxMessages(e.target.value)} dir="ltr" />
            </Field>
            <Field label="حداکثر کاربر (اختیاری)" htmlFor="c-users" error={touched && !usersOk ? "عدد معتبر" : undefined}>
              <Input id="c-users" inputMode="numeric" value={maxUsers} onChange={(e) => setMaxUsers(e.target.value)} placeholder="بدون سقف" dir="ltr" />
            </Field>
          </div>
          {stats && !stats.accountsAvailable && <Notice tone="warn">الان اکانت آزادی برای عضویت نیست (همه مشغول، در استراحت یا به سقف عضویت ۲۴ ساعته رسیده‌اند).</Notice>}
          <Button className="w-full" loading={busy} disabled={!link.trim()} onClick={() => void start()}>
            شروع جمع‌آوری
          </Button>
        </Card>
      </div>

      <div>
        <SectionTitle>جمع‌آوری‌ها</SectionTitle>
        {error && !data && (
          <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
            {error}
          </Notice>
        )}
        {loading && !data && <ListSkeleton rows={3} />}
        {data && !rows.length && <Empty title="هنوز جمع‌آوری‌ای نیست" />}
        {!!rows.length && (
          <Card>
            {rows.map((c, i) => (
              <Link key={c.id} href={`/collect/${c.id}`} className={`press block px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{c.groupTitle || c.groupLink}</div>
                    <div className="mt-0.5 truncate text-[12px] text-[var(--muted)]">
                      {faNum(c.collected)} کاربر جدید · {faNum(c.unused ?? 0)} آماده · {faNum(c.scannedMessages)} پیام · {relativeTime(c.createdAt)}
                    </div>
                  </div>
                  <Badge tone={c.status}>{COLLECTION_STATUS_FA[c.status] ?? c.status}</Badge>
                </div>
              </Link>
            ))}
          </Card>
        )}
      </div>
    </div>
  );
}
