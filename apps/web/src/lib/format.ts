export function faNum(value: string | number | null | undefined) {
  if (value == null) return "۰";
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(n)) return String(value);
  return n.toLocaleString("fa-IR");
}

export function faPercent(part: number, total: number) {
  if (!total) return "۰٪";
  return `${faNum(Math.round((part / total) * 100))}٪`;
}

/** "۵ دقیقه پیش" / "۲ ساعت دیگر" */
export function relativeTime(date: string | Date | null | undefined, now = Date.now()) {
  if (!date) return "";
  const t = typeof date === "string" ? new Date(date).getTime() : date.getTime();
  const diff = t - now;
  const abs = Math.abs(diff);
  const suffix = diff > 0 ? "دیگر" : "پیش";
  if (abs < 45_000) return diff > 0 ? "چند لحظه دیگر" : "همین الان";
  const min = Math.round(abs / 60_000);
  if (min < 60) return `${faNum(min)} دقیقه ${suffix}`;
  const hours = Math.round(abs / 3_600_000);
  if (hours < 24) return `${faNum(hours)} ساعت ${suffix}`;
  const days = Math.round(abs / 86_400_000);
  if (days < 30) return `${faNum(days)} روز ${suffix}`;
  return new Date(t).toLocaleDateString("fa-IR");
}

/** 3725s → "۱ ساعت و ۲ دقیقه" */
export function duration(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 1) return `${faNum(Math.max(1, Math.round(ms / 1000)))} ثانیه`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (!h) return `${faNum(m)} دقیقه`;
  if (h >= 48) return `${faNum(Math.round(h / 24))} روز`;
  return m ? `${faNum(h)} ساعت و ${faNum(m)} دقیقه` : `${faNum(h)} ساعت`;
}

export function dateTime(date: string | Date | null | undefined) {
  if (!date) return "";
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleString("fa-IR", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function time(date: string | Date | null | undefined) {
  if (!date) return "";
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
