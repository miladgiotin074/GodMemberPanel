"use client";

/** The whole app crashed (even the layout): a minimal page with its own styles. */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="fa" dir="rtl">
      <body style={{ margin: 0, background: "#0f1214", color: "#e8eaed", fontFamily: "system-ui, sans-serif" }}>
        <div style={{ maxWidth: 360, margin: "80px auto", padding: 24, textAlign: "center" }}>
          <div style={{ fontSize: 17, fontWeight: 600 }}>پنل با خطا روبه‌رو شد</div>
          <p style={{ fontSize: 14, lineHeight: 1.8, color: "#9aa0a6" }}>دوباره تلاش کنید؛ اگر تکرار شد پنل را ببندید و از ربات دوباره باز کنید.</p>
          <button
            onClick={reset}
            style={{ marginTop: 16, height: 44, padding: "0 20px", borderRadius: 16, border: 0, background: "#3ddc97", color: "#0f1214", fontWeight: 600 }}
          >
            تلاش مجدد
          </button>
        </div>
      </body>
    </html>
  );
}
