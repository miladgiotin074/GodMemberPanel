"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";

const tabs = [
  { href: "/", label: "خانه", icon: HomeIcon },
  { href: "/orders", label: "سفارش", icon: ListIcon },
  { href: "/accounts", label: "اکانت", icon: UsersIcon },
  { href: "/settings", label: "تنظیمات", icon: GearIcon },
];

const titles: Record<string, string> = {
  "/": "God Member",
  "/orders": "سفارش‌ها",
  "/orders/new": "سفارش جدید",
  "/accounts": "اکانت‌ها",
  "/settings": "تنظیمات",
  "/admins": "ادمین‌ها",
};

export const statusLabel: Record<string, string> = {
  RUNNING: "در حال اجرا",
  QUEUED: "در صف",
  COMPLETED: "تمام شد",
  FAILED: "ناموفق",
  PAUSED: "متوقف",
  CANCELLED: "لغو شد",
  PENDING: "در انتظار",
  CLAIMED: "در حال انجام",
  ACTIVE: "فعال",
  FLOOD_WAIT: "فلود",
  COOLING: "خنک‌سازی",
  BANNED: "بن",
  DEAD_SESSION: "سشن مرده",
  DISABLED: "غیرفعال",
  SKIPPED: "اسکیپ",
  SUCCESS: "موفق",
  ALREADY_MEMBER: "عضو بوده",
  PRIVACY: "خصوصی",
  INVALID: "نامعتبر",
  FLOOD: "فلود",
  SUPER_ADMIN: "سوپرادمین",
  ADMIN: "ادمین",
};

export function faNum(value: string | number) {
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(n)) return String(value);
  return n.toLocaleString("fa-IR");
}

export function haptic(kind: "light" | "medium" | "success" | "error" | "warning" = "light") {
  const h = window.Telegram?.WebApp?.HapticFeedback;
  if (!h) return;
  if (kind === "success" || kind === "error" || kind === "warning") h.notificationOccurred(kind);
  else h.impactOccurred(kind);
}

function titleFor(path: string) {
  if (titles[path]) return titles[path];
  if (path.startsWith("/orders/")) return "جزئیات سفارش";
  return "God Member";
}

function isTabRoot(path: string) {
  return path === "/" || path === "/orders" || path === "/accounts" || path === "/settings";
}

export function Shell({ children, adminName }: { children: ReactNode; adminName?: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const showFab = pathname === "/" || pathname === "/orders";
  const root = isTabRoot(pathname);

  return (
    <div className="mx-auto min-h-screen max-w-lg bg-[var(--bg)]">
      <header
        className="sticky top-0 z-30 flex items-center gap-1 border-b border-[var(--line)] px-2"
        style={{
          height: "calc(var(--bar-h) + var(--safe-t))",
          paddingTop: "var(--safe-t)",
          background: "rgba(15, 18, 20, 0.92)",
          backdropFilter: "blur(16px)",
        }}
      >
        {root ? (
          <div className="grid h-10 w-10 place-items-center rounded-full bg-[var(--accent-dim)] text-sm font-bold text-[var(--accent)]">
            {(adminName || "A").slice(0, 1)}
          </div>
        ) : (
          <button
            type="button"
            aria-label="بازگشت"
            onClick={() => {
              haptic("light");
              if (window.history.length > 1) router.back();
              else router.push("/");
            }}
            className="press grid h-10 w-10 place-items-center rounded-full text-[var(--text)]"
          >
            <BackIcon />
          </button>
        )}
        <div className="min-w-0 flex-1">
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
          className="press fixed z-40 grid h-14 w-14 place-items-center rounded-2xl bg-[var(--accent)] text-[var(--on-accent)] shadow-[0_8px_24px_rgba(61,220,151,0.35)]"
          style={{
            left: "max(16px, calc(50vw - 16rem + 16px))",
            bottom: "calc(var(--nav-h) + var(--safe-b) + 16px)",
          }}
        >
          <PlusIcon />
        </Link>
      )}

      <nav
        className="fixed inset-x-0 bottom-0 z-30 mx-auto max-w-lg border-t border-[var(--line)] bg-[var(--surface)]"
        style={{ height: "calc(var(--nav-h) + var(--safe-b))", paddingBottom: "var(--safe-b)" }}
      >
        <div className="grid h-[var(--nav-h)] grid-cols-4">
          {tabs.map((tab) => {
            const active =
              tab.href === "/"
                ? pathname === "/"
                : pathname === tab.href || pathname.startsWith(`${tab.href}/`);
            const Icon = tab.icon;
            return (
              <Link
                key={tab.href}
                href={tab.href}
                aria-current={active ? "page" : undefined}
                onClick={() => haptic("light")}
                className="press flex flex-col items-center justify-center gap-1"
              >
                <span
                  className={`grid h-8 w-14 place-items-center rounded-full ${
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
}: {
  label: string;
  value: string | number;
  tone?: "default" | "ok" | "warn" | "danger";
}) {
  const color =
    tone === "ok"
      ? "text-[var(--ok)]"
      : tone === "warn"
        ? "text-[var(--warn)]"
        : tone === "danger"
          ? "text-[var(--danger)]"
          : "text-white";
  return (
    <div className="rounded-2xl bg-[var(--surface-2)] px-3 py-3">
      <div className="text-[11px] text-[var(--muted)]">{label}</div>
      <div className={`mt-1 text-[22px] font-semibold leading-none ${color}`}>{faNum(value)}</div>
    </div>
  );
}

export function Button({
  children,
  onClick,
  variant = "primary",
  type = "button",
  disabled,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "primary" | "ghost" | "danger";
  type?: "button" | "submit";
  disabled?: boolean;
  className?: string;
}) {
  const styles =
    variant === "primary"
      ? "bg-[var(--accent)] text-[var(--on-accent)]"
      : variant === "danger"
        ? "bg-[rgba(255,138,128,0.14)] text-[var(--danger)]"
        : "bg-[var(--surface-3)] text-[var(--text)]";
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={() => {
        haptic(variant === "danger" ? "medium" : "light");
        onClick?.();
      }}
      className={`press h-12 rounded-2xl px-4 text-sm font-semibold disabled:opacity-45 ${styles} ${className}`}
    >
      {children}
    </button>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`h-12 w-full rounded-2xl bg-[var(--surface-2)] px-3 text-sm text-white outline-none placeholder:text-[var(--muted)] focus:ring-2 focus:ring-[var(--accent)] disabled:opacity-60 ${props.className || ""}`}
    />
  );
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={`w-full rounded-2xl bg-[var(--surface-2)] px-3 py-3 text-sm leading-6 text-white outline-none placeholder:text-[var(--muted)] focus:ring-2 focus:ring-[var(--accent)] ${props.className || ""}`}
    />
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <label className="mb-1.5 block px-1 text-[12px] text-[var(--muted)]">{children}</label>;
}

const badgeTone: Record<string, string> = {
  RUNNING: "bg-sky-400/15 text-sky-300",
  QUEUED: "bg-violet-400/15 text-violet-300",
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
  CANCELLED: "bg-white/10 text-[var(--muted)]",
  DEAD_SESSION: "bg-white/10 text-[var(--muted)]",
  DISABLED: "bg-white/10 text-[var(--muted)]",
  SKIPPED: "bg-white/10 text-[var(--muted)]",
  PENDING: "bg-white/10 text-[var(--muted)]",
  default: "bg-white/10 text-[var(--muted)]",
};

export function Badge({ children, tone = "default" }: { children: ReactNode; tone?: string }) {
  const label = typeof children === "string" ? statusLabel[children] || children : children;
  return (
    <span className={`inline-flex shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium ${badgeTone[tone] || badgeTone.default}`}>
      {label}
    </span>
  );
}

export function Progress({ value }: { value: number }) {
  const width = Math.max(0, Math.min(100, value));
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={width} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full rounded-full bg-[var(--accent)] transition-all duration-500" style={{ width: `${width}%` }} />
    </div>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-3xl bg-[var(--surface)] px-4 py-10 text-center">
      <div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-[var(--surface-2)] text-[var(--muted)]">
        <InboxIcon />
      </div>
      <div className="text-sm font-medium">{title}</div>
      {hint && <div className="mt-1 text-xs leading-5 text-[var(--muted)]">{hint}</div>}
    </div>
  );
}

export function Notice({ children, tone = "ok" }: { children: ReactNode; tone?: "ok" | "danger" | "warn" }) {
  const color = tone === "danger" ? "text-[var(--danger)]" : tone === "warn" ? "text-[var(--warn)]" : "text-[var(--ok)]";
  return <div className={`rounded-2xl bg-[var(--surface-2)] px-3 py-3 text-sm leading-6 ${color}`}>{children}</div>;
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
  options: Array<{ id: string; label: string }>;
}) {
  return (
    <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
      {options.map((option) => {
        const on = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            onClick={() => {
              haptic("light");
              onChange(option.id);
            }}
            className={`press h-8 shrink-0 rounded-full px-3 text-[12px] font-medium ${
              on ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--surface-2)] text-[var(--muted)]"
            }`}
          >
            {option.label}
          </button>
        );
      })}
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

export function Sheet({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 bg-black/55" onClick={onClose}>
      <div className="flex h-full items-end justify-center px-3" style={{ paddingBottom: "calc(var(--safe-b) + 12px)" }}>
        <div
          className="sheet-in w-full max-w-lg rounded-3xl bg-[var(--surface-2)] p-3"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-white/15" />
          {title && <div className="px-2 pb-2 text-sm font-semibold">{title}</div>}
          {children}
          <button type="button" onClick={onClose} className="press mt-2 h-12 w-full rounded-2xl bg-[var(--surface-3)] text-sm font-semibold">
            بستن
          </button>
        </div>
      </div>
    </div>
  );
}

export function Dialog({
  open,
  title,
  text,
  confirmLabel,
  danger,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  text: string;
  confirmLabel: string;
  danger?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 grid place-items-end bg-black/55 px-4" style={{ paddingBottom: "calc(var(--safe-b) + 16px)" }} onClick={onClose}>
      <div className="sheet-in w-full max-w-lg rounded-3xl bg-[var(--surface-2)] p-4" onClick={(e) => e.stopPropagation()}>
        <div className="text-base font-semibold">{title}</div>
        <p className="mt-2 text-sm leading-6 text-[var(--muted)]">{text}</p>
        <div className="mt-4 grid grid-cols-2 gap-2">
          <Button variant="ghost" onClick={onClose}>
            انصراف
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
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
