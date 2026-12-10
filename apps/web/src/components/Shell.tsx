"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { ORDER_STATUS_FA, SKIP_REASON_FA, WAIT_FA } from "@gmp/shared/messages-fa";
import { faNum, setPanelTimezone } from "@/lib/format";
import { useApi } from "@/hooks/useApi";
import { Toaster } from "./Toast";
import { TG_ERROR_FA } from "@gmp/shared/tg-errors";

export { faNum };

const tabs = [
  { href: "/", label: "خانه", icon: HomeIcon },
  { href: "/orders", label: "سفارش‌ها", icon: ListIcon },
  { href: "/accounts", label: "اکانت‌ها", icon: UsersIcon },
  { href: "/settings", label: "تنظیمات", icon: GearIcon },
];

const titles: Record<string, string> = {
  "/": "God Member",
  "/orders": "سفارش‌ها",
  "/orders/new": "سفارش جدید",
  "/accounts": "اکانت‌ها",
  "/settings": "تنظیمات",
  "/admins": "ادمین‌ها",
  "/memory": "لیست سیاه و حافظه",
  "/audit": "گزارش کارهای ادمین‌ها",
  "/collect": "جمع‌آوری هدف از گروه",
};

export const statusLabel: Record<string, string> = {
  ...ORDER_STATUS_FA,
  CLAIMED: "در حال انجام",
  ACTIVE: "فعال",
  FLOOD_WAIT: "فلود",
  COOLING: "استراحت",
  BANNED: "بن",
  DEAD_SESSION: "سشن مرده",
  DISABLED: "خاموش",
  SKIPPED: "رد شده",
  SUCCESS: "اضافه شد",
  ALREADY_MEMBER: "از قبل عضو",
  PRIVACY: "حریم خصوصی",
  INVALID: "نامعتبر",
  FLOOD: "فلود",
  SUPER_ADMIN: "سوپرادمین",
  ADMIN: "ادمین",
};

/** Human readable reasons for account skip / invite error codes */
export const reasonLabel: Record<string, string> = {
  HOUR_LIMIT: "سقف دعوت ساعتی پر شد",
  DAY_LIMIT: "سقف دعوت ۲۴ ساعته پر شد",
  ADD_LIMIT: "سقف ادد ۲۴ ساعته پر شد",
  JOIN_LIMIT: "سقف عضویت در گروه پر شد",
  CONTACT_LIMIT: "سقف افزودن شماره پر شد",
  NOT_A_USER: "یوزرنیم مال گروه/کانال است",
  USER_DELETED: "اکانت حذف شده",
  ALREADY_IN_GROUP: "از قبل عضو گروه است",
  USERNAME_NOT_OCCUPIED: "یوزرنیم وجود ندارد",
  FLOOD_WAIT: "فلود — در استراحت",
  COOLING: "محدودیت اسپم — در استراحت",
  BUSY: "مشغول سفارش دیگر",
  NETWORK: "مشکل اتصال",
  DEAD_SESSION: "سشن مرده",
  BANNED: "بن شده",
  DISABLED: "خاموش",
  USER_PRIVACY_RESTRICTED: "اجازه افزودن نمی‌دهد",
  PREMIUM_REQUIRED: "فقط با پریمیوم",
  USER_NOT_MUTUAL_CONTACT: "مخاطب دوطرفه نیست",
  USERNAME_NOT_FOUND: "یوزرنیم وجود ندارد",
  PHONE_NOT_ON_TELEGRAM: "شماره در تلگرام نیست",
  USER_CHANNELS_TOO_MUCH: "عضو گروه‌های زیادی است",
  USER_BOT: "ربات است",
  USER_ID_INVALID: "کاربر نامعتبر",
  INPUT_USER_DEACTIVATED: "اکانت حذف شده",
  USER_KICKED: "از گروه اخراج شده",
  USER_ALREADY_PARTICIPANT: "از قبل عضو است",
  INVITE_ADMIN_ONLY: "فقط ادمین می‌تواند عضو اضافه کند",
  MAX_ATTEMPTS: "بعد از چند تلاش نتیجه نداد",
  TIMEOUT: "پاسخ تلگرام دیر رسید",
};

export function reasonText(code?: string | null) {
  if (!code) return "";
  if (reasonLabel[code]) return reasonLabel[code];
  if (TG_ERROR_FA[code]) return TG_ERROR_FA[code];
  if (SKIP_REASON_FA[code]) return SKIP_REASON_FA[code];
  if (code.startsWith("STREAK")) return SKIP_REASON_FA.STREAK;
  if (code.startsWith("NO_INVITE_RIGHTS")) return "اجازه دعوت در گروه ندارد";
  if (code.startsWith("JOIN_FAILED")) return `عضویت ناموفق (${code.split(":")[1]?.trim() || "?"})`;
  return code;
}

export function haptic(kind: "light" | "medium" | "success" | "error" | "warning" | "select" = "light") {
  const h = typeof window !== "undefined" ? window.Telegram?.WebApp?.HapticFeedback : undefined;
  if (!h) return;
  try {
    if (kind === "select") h.selectionChanged();
    else if (kind === "success" || kind === "error" || kind === "warning") h.notificationOccurred(kind);
    else h.impactOccurred(kind);
  } catch {
    /* unsupported on this client */
  }
}

function titleFor(path: string) {
  if (titles[path]) return titles[path];
  if (path.startsWith("/orders/")) return "جزئیات سفارش";
  if (path.startsWith("/collect/")) return "جمع‌آوری";
  return "God Member";
}

function isTabRoot(path: string) {
  return path === "/" || path === "/orders" || path === "/accounts" || path === "/settings";
}

/**
 * Open sheets / dialogs register their close handler here: Telegram's back
 * button (and Android back) closes the top one first, then navigates.
 */
const backStack: Array<{ id: number; close: () => void }> = [];
const backListeners = new Set<() => void>();
let backSeq = 0;
function notifyBack() {
  backListeners.forEach((fn) => fn());
}
function subscribeBack(fn: () => void) {
  backListeners.add(fn);
  return () => backListeners.delete(fn);
}
export function useBackLayer(open: boolean, close: () => void) {
  const cb = useRef(close);
  cb.current = close;
  useEffect(() => {
    if (!open) return;
    const id = ++backSeq;
    backStack.push({ id, close: () => cb.current() });
    notifyBack();
    return () => {
      const i = backStack.findIndex((l) => l.id === id);
      if (i >= 0) backStack.splice(i, 1);
      notifyBack();
    };
  }, [open]);
}

function useTelegramBackButton(visible: boolean, onBack: () => void) {
  const cb = useRef(onBack);
  cb.current = onBack;
  useEffect(() => {
    const bb = window.Telegram?.WebApp?.BackButton;
    const supported = window.Telegram?.WebApp?.isVersionAtLeast?.("6.1");
    if (!bb || !supported) return;
    const handler = () => cb.current();
    if (visible) {
      bb.show();
      bb.onClick(handler);
    } else {
      bb.hide();
    }
    return () => {
      bb.offClick(handler);
    };
  }, [visible]);
}

export function Shell({ children, adminName }: { children: ReactNode; adminName?: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const showFab = pathname === "/" || pathname === "/orders";
  const root = isTabRoot(pathname);
  const hasNativeBack =
    typeof window !== "undefined" &&
    Boolean(window.Telegram?.WebApp?.initData) &&
    Boolean(window.Telegram?.WebApp?.isVersionAtLeast?.("6.1"));

  const goBack = useCallback(() => {
    haptic("light");
    if (window.history.length > 1) router.back();
    else router.push(pathname.startsWith("/orders/") ? "/orders" : pathname.startsWith("/collect/") ? "/collect" : "/");
  }, [router, pathname]);

  const layers = useSyncExternalStore(subscribeBack, () => backStack.length, () => 0);
  const onBack = useCallback(() => {
    const top = backStack[backStack.length - 1];
    if (top) {
      haptic("light");
      top.close();
    } else goBack();
  }, [goBack]);
  useTelegramBackButton(!root || layers > 0, onBack);

  // All times in the panel follow the time zone of the settings
  const { data: settingsData } = useApi<{ settings: { timezone?: string } }>("/api/settings");
  useEffect(() => setPanelTimezone(settingsData?.settings?.timezone), [settingsData]);

  // Reopened from the minimized state: refresh what is on screen
  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    const onActivated = () => document.dispatchEvent(new Event("visibilitychange"));
    tg?.onEvent?.("activated", onActivated);
    return () => tg?.offEvent?.("activated", onActivated);
  }, []);

  // Keep the scroll position per page (back from a detail returns to the same spot)
  useEffect(() => {
    const key = `gmp:scroll:${pathname}`;
    let y = 0;
    try {
      y = Number(sessionStorage.getItem(key)) || 0;
    } catch {
      /* private mode */
    }
    requestAnimationFrame(() => window.scrollTo({ top: y }));
    const save = () => {
      try {
        sessionStorage.setItem(key, String(window.scrollY));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("scroll", save, { passive: true });
    return () => {
      save();
      window.removeEventListener("scroll", save);
    };
  }, [pathname]);

  return (
    <div className="mx-auto min-h-screen max-w-lg bg-[var(--bg)]">
      <header
        className="sticky top-0 z-30 flex items-center gap-1 border-b border-[var(--line)] px-2"
        style={{
          height: "calc(var(--bar-h) + var(--safe-t))",
          paddingTop: "var(--safe-t)",
          background: "rgba(15, 18, 20, 0.88)",
          backdropFilter: "saturate(1.4) blur(16px)",
          WebkitBackdropFilter: "saturate(1.4) blur(16px)",
        }}
      >
        {root || hasNativeBack ? (
          <div className="grid h-10 w-10 place-items-center">
            <div className="grid h-9 w-9 place-items-center rounded-full bg-[var(--accent-dim)] text-sm font-bold text-[var(--accent)]">
              {(adminName || "A").slice(0, 1).toUpperCase()}
            </div>
          </div>
        ) : (
          <button
            type="button"
            aria-label="بازگشت"
            onClick={goBack}
            className="press grid h-10 w-10 place-items-center rounded-full text-[var(--text)] hover:bg-white/5"
          >
            <BackIcon />
          </button>
        )}
        <div className="min-w-0 flex-1 px-1">
          <div className="truncate text-[17px] font-semibold">{titleFor(pathname)}</div>
          {root && adminName && pathname !== "/" && (
            <div className="truncate text-[11px] text-[var(--muted)]">{adminName}</div>
          )}
        </div>
      </header>

      <main
        className="px-4"
        style={{
          paddingBottom: showFab
            ? "calc(var(--nav-h) + var(--safe-b) + 92px)"
            : "calc(var(--nav-h) + var(--safe-b) + 24px)",
        }}
      >
        <div key={pathname} className="app-scroll">
          {children}
        </div>
      </main>

      {showFab && (
        <Link
          href="/orders/new"
          aria-label="سفارش جدید"
          onClick={() => haptic("medium")}
          className="press fixed z-40 flex h-14 items-center gap-2 rounded-2xl bg-[var(--accent)] pe-5 ps-4 text-sm font-semibold text-[var(--on-accent)] shadow-[0_8px_24px_rgba(61,220,151,0.35)]"
          style={{
            left: "max(16px, calc(50vw - 16rem + 16px))",
            bottom: "calc(var(--nav-h) + var(--safe-b) + 16px)",
          }}
        >
          <PlusIcon />
          <span>سفارش</span>
        </Link>
      )}

      <nav
        className="fixed inset-x-0 bottom-0 z-30 mx-auto max-w-lg border-t border-[var(--line)] bg-[var(--surface)]"
        style={{ height: "calc(var(--nav-h) + var(--safe-b))", paddingBottom: "var(--safe-b)" }}
        aria-label="منوی اصلی"
      >
        <div className="grid h-[var(--nav-h)] grid-cols-4">
          {tabs.map((tab) => {
            const active =
              tab.href === "/"
                ? pathname === "/"
                : pathname === tab.href || pathname.startsWith(`${tab.href}/`) || (tab.href === "/orders" && pathname.startsWith("/collect")) || (tab.href === "/settings" && ["/admins", "/memory", "/audit"].includes(pathname));
            const Icon = tab.icon;
            return (
              <Link
                key={tab.href}
                href={tab.href}
                prefetch
                aria-current={active ? "page" : undefined}
                onClick={() => haptic("select")}
                className="press flex flex-col items-center justify-center gap-1"
              >
                <span
                  className={`grid h-8 w-14 place-items-center rounded-full transition-colors ${
                    active ? "bg-[var(--accent-dim)] text-[var(--accent)]" : "text-[var(--muted)]"
                  }`}
                >
                  <Icon active={active} />
                </span>
                <span className={`text-[11px] ${active ? "font-semibold text-[var(--accent)]" : "text-[var(--muted)]"}`}>
                  {tab.label}
                </span>
              </Link>
            );
          })}
        </div>
      </nav>
      <Toaster />
    </div>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`overflow-hidden rounded-3xl bg-[var(--surface)] ${className}`}>{children}</section>;
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-3 px-1">
      <h2 className="text-[13px] font-medium text-[var(--muted)]">{children}</h2>
      {action}
    </div>
  );
}

export function Stat({
  label,
  value,
  tone = "default",
  sub,
}: {
  label: string;
  value: string | number;
  tone?: "default" | "ok" | "warn" | "danger" | "info";
  sub?: ReactNode;
}) {
  const color =
    tone === "ok"
      ? "text-[var(--ok)]"
      : tone === "warn"
        ? "text-[var(--warn)]"
        : tone === "danger"
          ? "text-[var(--danger)]"
          : tone === "info"
            ? "text-[var(--info)]"
            : "text-[var(--text)]";
  return (
    <div className="rounded-2xl bg-[var(--surface-2)] px-3 py-3">
      <div className="truncate text-[11px] text-[var(--muted)]">{label}</div>
      <div className={`mt-1 text-[22px] font-semibold leading-none tabular-nums ${color}`}>
        {typeof value === "number" ? faNum(value) : value}
      </div>
      {sub && <div className="mt-1 truncate text-[11px] text-[var(--muted)]">{sub}</div>}
    </div>
  );
}

export function Spinner({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent ${className}`}
    />
  );
}

export function Button({
  children,
  onClick,
  variant = "primary",
  type = "button",
  disabled,
  loading,
  size = "md",
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "primary" | "ghost" | "danger" | "soft";
  type?: "button" | "submit";
  disabled?: boolean;
  loading?: boolean;
  size?: "sm" | "md";
  className?: string;
}) {
  const styles =
    variant === "primary"
      ? "bg-[var(--accent)] text-[var(--on-accent)]"
      : variant === "danger"
        ? "bg-[rgba(255,138,128,0.14)] text-[var(--danger)]"
        : variant === "soft"
          ? "bg-[var(--accent-dim)] text-[var(--accent)]"
          : "bg-[var(--surface-3)] text-[var(--text)]";
  const sizing = size === "sm" ? "h-9 rounded-xl px-3 text-[13px]" : "h-12 rounded-2xl px-4 text-sm";
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      onClick={() => {
        haptic(variant === "danger" ? "medium" : "light");
        onClick?.();
      }}
      className={`press inline-flex items-center justify-center gap-2 font-semibold disabled:opacity-45 ${sizing} ${styles} ${className}`}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
}

export function Input({ invalid, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return (
    <input
      {...props}
      aria-invalid={invalid || undefined}
      className={`h-12 w-full rounded-2xl bg-[var(--surface-2)] px-3 text-[15px] text-[var(--text)] outline-none placeholder:text-[var(--muted)] focus:ring-2 disabled:opacity-60 ${
        invalid ? "ring-2 ring-[var(--danger)] focus:ring-[var(--danger)]" : "focus:ring-[var(--accent)]"
      } ${props.className || ""}`}
    />
  );
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: React.Ref<HTMLTextAreaElement> }) {
  return (
    <textarea
      {...props}
      className={`w-full rounded-2xl bg-[var(--surface-2)] px-3 py-3 text-[15px] leading-6 text-[var(--text)] outline-none placeholder:text-[var(--muted)] focus:ring-2 focus:ring-[var(--accent)] ${props.className || ""}`}
    />
  );
}

export function Label({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block px-1 text-[12px] text-[var(--muted)]">
      {children}
    </label>
  );
}

export function Field({
  label,
  hint,
  error,
  htmlFor,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {error ? (
        <div className="mt-1.5 px-1 text-[12px] leading-5 text-[var(--danger)]">{error}</div>
      ) : hint ? (
        <div className="mt-1.5 px-1 text-[11px] leading-5 text-[var(--muted)]">{hint}</div>
      ) : null}
    </div>
  );
}

const badgeTone: Record<string, string> = {
  RUNNING: "bg-sky-400/15 text-sky-300",
  QUEUED: "bg-violet-400/15 text-violet-300",
  SCHEDULED: "bg-indigo-400/15 text-indigo-300",
  CLAIMED: "bg-violet-400/15 text-violet-300",
  COMPLETED: "bg-emerald-400/15 text-emerald-300",
  SUCCESS: "bg-emerald-400/15 text-emerald-300",
  ALREADY_MEMBER: "bg-sky-400/15 text-sky-300",
  FAILED: "bg-rose-400/15 text-rose-300",
  INVALID: "bg-rose-400/15 text-rose-300",
  PAUSED: "bg-amber-400/15 text-amber-200",
  FLOOD_WAIT: "bg-amber-400/15 text-amber-200",
  FLOOD: "bg-amber-400/15 text-amber-200",
  PRIVACY: "bg-amber-400/15 text-amber-200",
  COOLING: "bg-orange-400/15 text-orange-200",
  BANNED: "bg-rose-400/15 text-rose-300",
  ACTIVE: "bg-emerald-400/15 text-emerald-300",
  SUPER_ADMIN: "bg-violet-400/15 text-violet-300",
  ADMIN: "bg-sky-400/15 text-sky-300",
  CANCELLED: "bg-white/10 text-[var(--muted)]",
  DEAD_SESSION: "bg-white/10 text-[var(--muted)]",
  DISABLED: "bg-white/10 text-[var(--muted)]",
  SKIPPED: "bg-white/10 text-[var(--muted)]",
  PENDING: "bg-white/10 text-[var(--muted)]",
  default: "bg-white/10 text-[var(--muted)]",
};

export function Badge({ children, tone = "default" }: { children: ReactNode; tone?: string }) {
  const label = typeof children === "string" ? statusLabel[children] || children : children;
  const live = tone === "RUNNING";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${badgeTone[tone] || badgeTone.default}`}
    >
      {live && <span className="live-dot h-1.5 w-1.5 rounded-full bg-current" />}
      {label}
    </span>
  );
}

/** Single or stacked progress (success / failed / skipped share one bar) */
export function Progress({
  value,
  segments,
}: {
  value?: number;
  segments?: Array<{ value: number; color: string }>;
}) {
  const parts = segments ?? [{ value: value ?? 0, color: "var(--accent)" }];
  const total = Math.max(0, Math.min(100, parts.reduce((a, b) => a + b.value, 0)));
  return (
    <div
      className="flex h-1.5 overflow-hidden rounded-full bg-white/10"
      role="progressbar"
      aria-valuenow={Math.round(total)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {parts.map((p, i) => (
        <div
          key={i}
          className="h-full transition-[width] duration-500 first:rounded-s-full last:rounded-e-full"
          style={{ width: `${Math.max(0, Math.min(100, p.value))}%`, background: p.color }}
        />
      ))}
    </div>
  );
}

/** done = added + already members + failed + skipped */
export function orderProgress(o: { totalTargets: number; successCount: number; memberCount?: number | null; failedCount: number; skippedCount: number }) {
  const t = o.totalTargets || 0;
  const pct = (n: number) => (t ? (n / t) * 100 : 0);
  const members = o.memberCount ?? 0;
  const done = o.successCount + members + o.failedCount + o.skippedCount;
  return {
    done,
    pct: t ? Math.min(100, Math.round((done / t) * 100)) : 0,
    segments: [
      { value: pct(o.successCount), color: "var(--accent)" },
      { value: pct(members), color: "var(--info)" },
      { value: pct(o.failedCount), color: "var(--danger)" },
      { value: pct(o.skippedCount), color: "var(--warn)" },
    ],
  };
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="rounded-3xl bg-[var(--surface)] px-4 py-10 text-center">
      <div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-[var(--surface-2)] text-[var(--muted)]">
        <InboxIcon />
      </div>
      <div className="text-sm font-medium">{title}</div>
      {hint && <div className="mx-auto mt-1 max-w-xs text-xs leading-5 text-[var(--muted)]">{hint}</div>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function Notice({
  children,
  tone = "ok",
  action,
}: {
  children: ReactNode;
  tone?: "ok" | "danger" | "warn" | "info";
  action?: ReactNode;
}) {
  const color =
    tone === "danger"
      ? "text-[var(--danger)]"
      : tone === "warn"
        ? "text-[var(--warn)]"
        : tone === "info"
          ? "text-[var(--info)]"
          : "text-[var(--ok)]";
  return (
    <div className={`flex items-center gap-3 rounded-2xl bg-[var(--surface-2)] px-3 py-3 text-sm leading-6 ${color}`} role={tone === "danger" ? "alert" : undefined}>
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`skel ${className}`} />;
}

export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <Card>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className={`space-y-2 px-4 py-3 ${i > 0 ? "border-t border-[var(--line)]" : ""}`}>
          <Skeleton className="h-4 w-2/3 rounded-lg" />
          <Skeleton className="h-3 w-1/3 rounded-lg" />
        </div>
      ))}
    </Card>
  );
}

export function FilterChips({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (id: string) => void;
  options: Array<{ id: string; label: string; count?: number }>;
}) {
  return (
    <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1" role="tablist">
      {options.map((option) => {
        const on = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => {
              if (on) return;
              haptic("select");
              onChange(option.id);
            }}
            className={`press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors ${
              on ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)] text-[var(--muted)]"
            }`}
          >
            {option.label}
            {option.count != null && (
              <span className={`tabular-nums ${on ? "opacity-75" : "opacity-60"}`}>{faNum(option.count)}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ id: T; label: string }>;
}) {
  return (
    <div className="grid rounded-full bg-[var(--surface)] p-1" style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }} role="tablist">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="tab"
          aria-selected={value === o.id}
          onClick={() => {
            haptic("select");
            onChange(o.id);
          }}
          className={`press h-10 rounded-full text-sm font-medium transition-colors ${
            value === o.id ? "bg-[var(--accent)] text-[var(--on-accent)]" : "text-[var(--muted)]"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function StickyBar({ children }: { children: ReactNode }) {
  return (
    <div
      className="sticky z-20 -mx-4 bg-gradient-to-t from-[var(--bg)] from-55% to-transparent px-4 pt-8"
      style={{ bottom: "calc(var(--nav-h) + var(--safe-b) + 8px)" }}
    >
      {children}
    </div>
  );
}

function useModal(open: boolean, onClose: () => void) {
  const cb = useRef(onClose);
  cb.current = onClose;
  useBackLayer(open, onClose);
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cb.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
}

export function Sheet({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  open: boolean;
  title?: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  useModal(open, onClose);
  if (!open) return null;
  return (
    <div className="fade-in fixed inset-0 z-50 bg-black/55" onClick={onClose} role="dialog" aria-modal="true">
      <div className="flex h-full items-end justify-center px-3" style={{ paddingBottom: "calc(var(--safe-b) + 12px)" }}>
        <div
          className="sheet-in max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-3xl bg-[var(--surface-2)] p-3"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-white/15" />
          {title && <div className="px-2 text-[15px] font-semibold">{title}</div>}
          {subtitle && <div className="px-2 pt-0.5 text-[12px] text-[var(--muted)]">{subtitle}</div>}
          <div className={title ? "mt-3" : ""}>{children}</div>
          <button type="button" onClick={onClose} className="press mt-2 h-12 w-full rounded-2xl bg-[var(--surface-3)] text-sm font-semibold">
            بستن
          </button>
        </div>
      </div>
    </div>
  );
}

export function SheetAction({
  children,
  onClick,
  danger,
  disabled,
  hint,
}: {
  children: ReactNode;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  hint?: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        haptic("light");
        onClick();
      }}
      className={`press flex min-h-12 w-full flex-col justify-center border-t border-[var(--line)] px-4 py-2.5 text-right text-sm first:border-t-0 disabled:opacity-50 ${
        danger ? "text-[var(--danger)]" : ""
      }`}
    >
      <span>{children}</span>
      {hint && <span className="mt-0.5 text-[11px] text-[var(--muted)]">{hint}</span>}
    </button>
  );
}

export function Dialog({
  open,
  title,
  text,
  confirmLabel,
  danger,
  busy,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  text: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  useModal(open, () => !busy && onClose());
  if (!open) return null;
  return (
    <div
      className="fade-in fixed inset-0 z-50 grid place-items-end bg-black/55 px-4"
      style={{ paddingBottom: "calc(var(--safe-b) + 16px)" }}
      onClick={() => !busy && onClose()}
      role="alertdialog"
      aria-modal="true"
    >
      <div className="sheet-in mx-auto w-full max-w-lg rounded-3xl bg-[var(--surface-2)] p-4" onClick={(e) => e.stopPropagation()}>
        <div className="text-base font-semibold">{title}</div>
        <div className="mt-2 text-sm leading-6 text-[var(--muted)]">{text}</div>
        <div className="mt-4 grid grid-cols-2 gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            انصراف
          </Button>
          <Button variant={danger ? "danger" : "primary"} loading={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ChevronIcon({ className = "" }: { className?: string }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={`text-[var(--muted)] ${className}`}>
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

export function RefreshIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4" />
    </svg>
  );
}

function HomeIcon({ active }: { active?: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill={active ? "currentColor" : "none"} stroke="currentColor" strokeWidth={active ? 1.2 : 1.8}>
      <path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1v-9.5Z" />
    </svg>
  );
}
function ListIcon({ active }: { active?: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={active ? 2.3 : 1.8}>
      <path d="M8 7h12M8 12h12M8 17h12" />
      <path d="M4 7h.01M4 12h.01M4 17h.01" strokeWidth="3" />
    </svg>
  );
}
function UsersIcon({ active }: { active?: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill={active ? "currentColor" : "none"} stroke="currentColor" strokeWidth={active ? 1.2 : 1.8}>
      <path d="M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1" />
      <circle cx="9.5" cy="7.5" r="3" />
      <path d="M20 19v-1a3.5 3.5 0 0 0-2.5-3.3" />
      <path d="M16.5 4.7a3 3 0 0 1 0 5.6" />
    </svg>
  );
}
function GearIcon({ active }: { active?: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill={active ? "currentColor" : "none"} stroke="currentColor" strokeWidth={active ? 1.2 : 1.8}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9c.3.6.9 1 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
    </svg>
  );
}
function BackIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M9 5l7 7-7 7" />
    </svg>
  );
}
function PlusIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
function InboxIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M3 13h5l2 3h4l2-3h5" />
      <path d="M4 6h16l1 7v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6l1-7Z" />
    </svg>
  );
}

/** Why a live order waits: "منتظر آزاد شدن سهمیه اکانت‌ها — تا ۱۴:۳۰" */
export function waitText(code?: string | null) {
  return code ? WAIT_FA[code] ?? code : "";
}
