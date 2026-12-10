"use client";

import Link from "next/link";
import { Card, ChevronIcon, Empty, faNum, ListSkeleton, Notice, SectionTitle, Skeleton, Stat, statusLabel } from "@/components/Shell";
import { HealthChip, HourBars, OrderRow, StaleChip, type OrderSummary } from "@/components/bits";
import { useAuth } from "@/components/AuthProvider";
import { useApi } from "@/hooks/useApi";
import { dateTime, getPanelTimezone, relativeTime } from "@/lib/format";

type Dashboard = {
  totalAccounts: number;
  availableAccounts: number;
  runningOrders: number;
  scheduledOrders: number;
  addsToday: number;
  membersToday: number;
  attemptsToday: number;
  successRateToday: number | null;
  hourly: Array<{ hour: string; adds: number; invites: number }>;
  pool: { ready: number; limit: number; resting: number; dead: number; disabled: number };
  nextFreeAt: string | null;
  accountStats: Record<string, number>;
  orderStats: Record<string, number>;
  setupIssues: string[];
  liveOrders: OrderSummary[];
  health: {
    worker: { ok: boolean; ageSec: number | null; active: number };
    bot: string;
    proxy: { ok: boolean; ms: number; error?: string } | null;
  };
};

function greeting() {
  const h = Number(new Date().toLocaleString("en-US", { timeZone: getPanelTimezone(), hour: "numeric", hourCycle: "h23" }));
  if (h < 5) return "شب بخیر";
  if (h < 12) return "صبح بخیر";
  if (h < 17) return "روز بخیر";
  return "عصر بخیر";
}

const BOT_FA: Record<string, string> = {
  polling: "ربات وصل است",
  starting: "ربات در حال اتصال",
  down: "ربات قطع است",
  disabled: "ربات تنظیم نشده",
  "invalid-token": "توکن ربات نامعتبر",
};

export default function DashboardPage() {
  const { admin } = useAuth();
  const { data, error, reload, stale, updatedAt } = useApi<Dashboard>("/api/dashboard", {
    // refresh while something is running, slowly otherwise
    refreshMs: (d) => (d?.runningOrders ? 15_000 : 60_000),
  });

  const name = admin?.displayName || admin?.username || "ادمین";
  const alerts = Object.entries(data?.accountStats || {}).filter(([status, count]) => count > 0 && !["ACTIVE", "DISABLED"].includes(status));

  return (
    <div className="space-y-5 pt-4">
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm text-[var(--muted)]">{greeting()}</div>
          <StaleChip stale={stale} updatedAt={updatedAt} onRetry={() => void reload()} />
        </div>
        <div className="text-[26px] font-semibold leading-tight">{name}</div>
        {data && (
          <div className="mt-1 text-[12px] text-[var(--muted)]">
            {Object.entries(data.orderStats)
              .filter(([, count]) => count > 0)
              .map(([status, count]) => `${faNum(count)} ${statusLabel[status] || status}`)
              .join(" · ") || "هنوز سفارشی ثبت نشده"}
          </div>
        )}
      </div>

      {error && !data && (
        <Notice tone="danger" action={<button onClick={() => void reload()} className="text-[12px] font-semibold underline">تلاش مجدد</button>}>
          {error}
        </Notice>
      )}

      {!data && !error && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[84px] rounded-2xl" />
            ))}
          </div>
          <ListSkeleton rows={3} />
        </div>
      )}

      {data && (
        <>
          <div className="flex flex-wrap gap-1.5">
            <HealthChip
              ok={data.health.worker.ok}
              label={data.health.worker.ok ? "ورکر فعال" : "ورکر قطع است"}
              title={data.health.worker.ageSec != null ? `آخرین علامت حیات ${faNum(data.health.worker.ageSec)} ثانیه پیش` : undefined}
            />
            <HealthChip ok={data.health.bot === "polling" ? true : data.health.bot === "starting" ? null : false} label={BOT_FA[data.health.bot] ?? data.health.bot} />
            <HealthChip
              ok={data.health.proxy ? data.health.proxy.ok : null}
              label={data.health.proxy ? (data.health.proxy.ok ? `پروکسی ${faNum(data.health.proxy.ms)}ms` : "پروکسی در دسترس نیست") : "پروکسی ؟"}
              title={data.health.proxy?.error}
            />
          </div>

          {data.setupIssues.includes("WORKER_DOWN") && (
            <Notice tone="danger">ورکر پاسخ نمی‌دهد؛ تا وقتی برنگردد هیچ سفارشی اجرا نمی‌شود. روی سرور: pm2 logs gmp-worker</Notice>
          )}
          {data.setupIssues.includes("API_CREDENTIALS") && (
            <Link href="/settings" className="block">
              <Notice tone="warn" action={<ChevronIcon />}>
                api_id و api_hash تلگرام تنظیم نشده‌اند؛ بدون آن‌ها هیچ اکانتی وصل نمی‌شود.
              </Notice>
            </Link>
          )}
          {data.setupIssues.includes("NO_ACCOUNTS") && (
            <Link href="/accounts?tab=add" className="block">
              <Notice tone="info" action={<ChevronIcon />}>
                هنوز اکانتی در استخر نیست. اول چند سشن اضافه کنید.
              </Notice>
            </Link>
          )}

          <div className="grid grid-cols-2 gap-3">
            <Stat
              label="اضافه‌شده امروز"
              value={data.addsToday}
              tone="ok"
              sub={data.successRateToday != null ? `از ${faNum(data.attemptsToday)} دعوت · ${faNum(data.successRateToday)}٪` : "هنوز دعوتی نشده"}
            />
            <Stat label="از قبل عضو (امروز)" value={data.membersToday} tone="info" sub="جزو اضافه‌شده‌ها حساب نمی‌شود" />
            <Stat
              label="سفارش جاری"
              value={data.runningOrders}
              tone={data.runningOrders ? "info" : "default"}
              sub={data.scheduledOrders ? `${faNum(data.scheduledOrders)} زمان‌بندی‌شده` : data.runningOrders ? "در حال اجرا یا در صف" : "سفارش فعالی نیست"}
            />
            <Stat label="اکانت آماده" value={data.pool.ready} tone="ok" sub={`از ${faNum(data.totalAccounts)} اکانت`} />
          </div>

          <Link href="/collect" className="press flex items-center justify-between rounded-3xl bg-[var(--surface)] px-4 py-3">
            <div>
              <div className="text-[14px] font-medium">جمع‌آوری هدف از گروه</div>
              <div className="text-[12px] text-[var(--muted)]">لینک گروه بدهید؛ کاربران فعال دارای یوزرنیم جمع می‌شوند</div>
            </div>
            <ChevronIcon />
          </Link>

          <Card className="p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="text-[13px] font-medium">ادد در ۲۴ ساعت گذشته</div>
              <div className="text-[11px] text-[var(--muted)]">سبز: اضافه شد · خاکستری: دعوت</div>
            </div>
            <HourBars data={data.hourly} />
          </Card>

          <div>
            <SectionTitle>وضعیت استخر</SectionTitle>
            <Card className="p-4">
              <div className="grid grid-cols-5 gap-2 text-center">
                {(
                  [
                    ["ready", "آماده", "text-[var(--ok)]", "/accounts?filter=ready"],
                    ["limit", "به سقف رسیده", "text-[var(--warn)]", "/accounts?filter=limit"],
                    ["resting", "استراحت", "text-[var(--warn)]", "/accounts?filter=resting"],
                    ["dead", "خراب", "text-[var(--danger)]", "/accounts?filter=dead"],
                    ["disabled", "خاموش", "text-[var(--muted)]", "/accounts?filter=disabled"],
                  ] as const
                ).map(([key, label, color, href]) => (
                  <Link key={key} href={href} className="press rounded-xl py-1">
                    <div className={`text-lg font-semibold tabular-nums ${color}`}>{faNum(data.pool[key])}</div>
                    <div className="mt-0.5 text-[10px] text-[var(--muted)]">{label}</div>
                  </Link>
                ))}
              </div>
              {data.nextFreeAt && (
                <div className="mt-3 text-center text-[11px] text-[var(--muted)]">
                  آزاد شدن اکانت بعدی: {dateTime(data.nextFreeAt)} ({relativeTime(data.nextFreeAt)})
                </div>
              )}
            </Card>
          </div>

          {!!alerts.length && (
            <div>
              <SectionTitle>اکانت‌های نیازمند توجه</SectionTitle>
              <div className="-mx-4 flex gap-2 overflow-x-auto px-4">
                {alerts.map(([status, count]) => (
                  <Link key={status} href={`/accounts?status=${status}`} className="press shrink-0 rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[12px] text-[var(--warn)]">
                    {faNum(count)} {statusLabel[status] || status}
                  </Link>
                ))}
              </div>
            </div>
          )}

          <div>
            <SectionTitle
              action={
                <Link href="/orders" className="text-[12px] font-medium text-[var(--accent)]">
                  همه سفارش‌ها
                </Link>
              }
            >
              سفارش‌های جاری
            </SectionTitle>
            {data.liveOrders.length === 0 && <Empty title="سفارش جاری نیست" hint="با دکمه «سفارش» پایین صفحه یک سفارش بسازید." />}
            {!!data.liveOrders.length && (
              <Card>
                {data.liveOrders.map((order, i) => (
                  <OrderRow key={order.id} order={order} first={i === 0} />
                ))}
              </Card>
            )}
          </div>
        </>
      )}
    </div>
  );
}
