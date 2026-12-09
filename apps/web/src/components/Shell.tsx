"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const nav = [
  { href: "/", label: "داشبورد" },
  { href: "/orders", label: "سفارش‌ها" },
  { href: "/orders/new", label: "سفارش جدید" },
  { href: "/accounts", label: "اکانت‌ها" },
  { href: "/settings", label: "تنظیمات" },
  { href: "/admins", label: "ادمین‌ها" },
];

export function Shell({
  children,
  adminName,
}: {
  children: ReactNode;
  adminName?: string;
}) {
  const pathname = usePathname();

  return (
    <div className="mx-auto flex min-h-screen max-w-5xl flex-col px-3 pb-24 pt-4 sm:px-5">
      <header className="mb-5 flex items-center justify-between gap-3">
        <div>
          <div className="text-xs tracking-[0.2em] text-[var(--accent)] uppercase">God Member</div>
          <h1 className="text-xl font-semibold text-white sm:text-2xl">پنل دعوت تلگرام</h1>
        </div>
        <div className="rounded-full border border-[var(--line)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--muted)]">
          {adminName || "Admin"}
        </div>
      </header>

      <nav className="mb-5 flex gap-2 overflow-x-auto pb-1">
        {nav.map((item) => {
          const active =
            item.href === "/"
              ? pathname === "/"
              : pathname === item.href || pathname.startsWith(item.href + "/");
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`whitespace-nowrap rounded-xl px-3 py-2 text-sm transition ${
                active
                  ? "bg-[var(--accent)] text-[#042f2e] font-semibold"
                  : "bg-[var(--bg-elevated)] text-[var(--muted)] border border-[var(--line)] hover:text-white"
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      <main className="flex-1">{children}</main>
    </div>
  );
}

export function Card({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`rounded-2xl border border-[var(--line)] bg-[var(--bg-elevated)]/90 p-4 shadow-[0_10px_40px_rgba(0,0,0,0.25)] ${className}`}
    >
      {children}
    </div>
  );
}

export function Stat({ label, value, tone = "default" }: { label: string; value: string | number; tone?: "default" | "ok" | "warn" | "danger" }) {
  const color =
    tone === "ok"
      ? "text-[var(--ok)]"
      : tone === "warn"
        ? "text-[var(--warn)]"
        : tone === "danger"
          ? "text-[var(--danger)]"
          : "text-white";
  return (
    <div className="rounded-xl border border-[var(--line)] bg-[var(--bg-soft)] p-3">
      <div className="text-xs text-[var(--muted)]">{label}</div>
      <div className={`mt-1 text-2xl font-semibold ${color}`}>{value}</div>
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
      ? "bg-[var(--accent)] text-[#042f2e] hover:brightness-110"
      : variant === "danger"
        ? "bg-[var(--danger)]/20 text-[var(--danger)] border border-[var(--danger)]/40"
        : "bg-transparent text-[var(--muted)] border border-[var(--line)] hover:text-white";
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-xl px-4 py-2.5 text-sm font-semibold transition disabled:opacity-50 ${styles} ${className}`}
    >
      {children}
    </button>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`w-full rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2.5 text-sm text-white outline-none placeholder:text-[var(--muted)] focus:border-[var(--accent)] ${props.className || ""}`}
    />
  );
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={`w-full rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2.5 text-sm text-white outline-none placeholder:text-[var(--muted)] focus:border-[var(--accent)] ${props.className || ""}`}
    />
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <label className="mb-1.5 block text-xs text-[var(--muted)]">{children}</label>;
}

export function Badge({ children, tone = "default" }: { children: ReactNode; tone?: string }) {
  const map: Record<string, string> = {
    RUNNING: "bg-sky-500/20 text-sky-300",
    QUEUED: "bg-violet-500/20 text-violet-300",
    COMPLETED: "bg-emerald-500/20 text-emerald-300",
    FAILED: "bg-rose-500/20 text-rose-300",
    PAUSED: "bg-amber-500/20 text-amber-300",
    CANCELLED: "bg-zinc-500/20 text-zinc-300",
    ACTIVE: "bg-emerald-500/20 text-emerald-300",
    FLOOD_WAIT: "bg-amber-500/20 text-amber-300",
    COOLING: "bg-orange-500/20 text-orange-300",
    BANNED: "bg-rose-500/20 text-rose-300",
    DEAD_SESSION: "bg-zinc-500/20 text-zinc-300",
    DISABLED: "bg-zinc-500/20 text-zinc-300",
    default: "bg-white/10 text-[var(--muted)]",
  };
  return (
    <span className={`inline-flex rounded-lg px-2 py-0.5 text-xs font-medium ${map[tone] || map.default}`}>
      {children}
    </span>
  );
}
