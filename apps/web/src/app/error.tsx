"use client";

import { useEffect } from "react";

/** A page crashed: say so in Persian and offer a retry instead of a blank screen. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <div className="mx-auto mt-10 max-w-sm rounded-3xl bg-[var(--surface)] px-5 py-8 text-center">
      <div className="text-base font-semibold">این صفحه با خطا روبه‌رو شد</div>
      <p className="mt-2 text-sm leading-6 text-[var(--muted)]">اطلاعات شما سالم است. دوباره تلاش کنید؛ اگر تکرار شد، پنل را ببندید و دوباره باز کنید.</p>
      <div className="mt-5 flex justify-center gap-2">
        <button onClick={reset} className="press h-11 rounded-2xl bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--on-accent)]">
          تلاش مجدد
        </button>
        <a href="/" className="press grid h-11 place-items-center rounded-2xl bg-[var(--surface-3)] px-5 text-sm font-semibold">
          خانه
        </a>
      </div>
    </div>
  );
}
