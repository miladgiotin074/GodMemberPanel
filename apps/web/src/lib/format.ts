import { toEnDigits, toFaDigits } from "@gmp/shared/parse";
import { DEFAULT_TIMEZONE, faDateTime, startOfDayInTz } from "@gmp/shared/tz";

export { toEnDigits, toFaDigits };

/** Panel time zone (from the settings); every time in the panel is shown in it. */
let panelTz = DEFAULT_TIMEZONE;
export function setPanelTimezone(tz: string | null | undefined) {
  if (tz) panelTz = tz;
}
export function getPanelTimezone() {
  return panelTz;
}

export function faNum(value: string | number | null | undefined) {
  if (value == null) return "۰";
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(n)) return toFaDigits(String(value));
  return n.toLocaleString("fa-IR");
}

/** Any text (server messages, codes) with Persian digits. */
export function faText(text: string | null | undefined) {
  return text ? toFaDigits(text) : "";
}

export function faPercent(part: number, total: number) {
  if (!total) return "۰٪";
  return `${faNum(Math.round((part / total) * 100))}٪`;
}

/** Number typed with any digits → number or NaN ("" → NaN). */
export function parseNum(text: string) {
  const t = toEnDigits(text).trim().replace(/[,٬]/g, "");
  return t === "" ? Number.NaN : Number(t);
}

/** "۵ دقیقه پیش" / "۲ ساعت دیگر" */
export function relativeTime(date: string | Date | null | undefined, now = Date.now()) {
  if (!date) return "";
  const t = typeof date === "string" ? new Date(date).getTime() : date.getTime();
  if (!Number.isFinite(t)) return "";
  const diff = t - now;
  const abs = Math.abs(diff);
  const suffix = diff > 0 ? "دیگر" : "پیش";
  if (abs < 45_000) return diff > 0 ? "چند لحظه دیگر" : "همین الان";
  if (abs < 90_000) return `۱ دقیقه ${suffix}`;
  const min = Math.floor(abs / 60_000);
  if (min < 60) return `${faNum(min)} دقیقه ${suffix}`;
  const hours = Math.floor(abs / 3_600_000);
  if (hours < 24) return `${faNum(hours)} ساعت ${suffix}`;
  const days = Math.floor(abs / 86_400_000);
  if (days < 30) return `${faNum(days)} روز ${suffix}`;
  return new Date(t).toLocaleDateString("fa-IR", { timeZone: panelTz });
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

/** Time in the panel zone, with the date when it is not today. */
export function dateTime(date: string | Date | null | undefined) {
  if (!date) return "";
  return faDateTime(date, panelTz);
}

/** hh:mm:ss in the panel zone (logs), with the date when not today */
export function time(date: string | Date | null | undefined) {
  if (!date) return "";
  const d = typeof date === "string" ? new Date(date) : date;
  const t = d.toLocaleTimeString("fa-IR", { timeZone: panelTz, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const today = startOfDayInTz(panelTz).getTime() === startOfDayInTz(panelTz, d).getTime();
  return today ? t : `${d.toLocaleDateString("fa-IR", { timeZone: panelTz, month: "short", day: "numeric" })}، ${t}`;
}

/** hh:mm in the panel zone (chart labels) */
export function hourLabel(date: string | Date) {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleTimeString("fa-IR", { timeZone: panelTz, hour: "2-digit", minute: "2-digit" });
}

/** datetime-local input value (in the panel zone) ↔ ISO */
export function toLocalInput(iso: string | Date | null | undefined) {
  if (!iso) return "";
  const d = typeof iso === "string" ? new Date(iso) : iso;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: panelTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}`;
}

export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const [date, hm] = value.split("T");
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = (hm || "00:00").split(":").map(Number);
  // Interpret the wall time in the panel zone
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const asZone = new Date(new Date(guess).toLocaleString("en-US", { timeZone: panelTz }));
  const asUtc = new Date(new Date(guess).toLocaleString("en-US", { timeZone: "UTC" }));
  const offset = asZone.getTime() - asUtc.getTime();
  return new Date(guess - offset).toISOString();
}
