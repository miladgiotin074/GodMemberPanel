/**
 * Time-zone helpers without a date library (Intl only). The panel time zone is
 * a setting (default Asia/Tehran), independent of the server clock.
 */

export const DEFAULT_TIMEZONE = "Asia/Tehran";

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(tz: string) {
  let f = partsFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsFormatters.set(tz, f);
  }
  return f;
}

function safeTz(tz: string | null | undefined) {
  if (!tz) return DEFAULT_TIMEZONE;
  try {
    partsFormatter(tz);
    return tz;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function zonedParts(date: Date, tz?: string | null): ZonedParts {
  const parts = partsFormatter(safeTz(tz)).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

/** Offset of the zone at `date` in ms (local − UTC). */
function offsetMs(date: Date, tz?: string | null) {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant of local midnight (start of "today") in the zone. */
export function startOfDayInTz(tz?: string | null, now = new Date()): Date {
  const p = zonedParts(now, tz);
  const localMidnightAsUtc = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  return new Date(localMidnightAsUtc - offsetMs(now, tz));
}

export function hourInTz(date: Date, tz?: string | null) {
  return zonedParts(date, tz).hour;
}

/** Next instant (strictly after now) when the local clock shows hour:00. */
export function nextLocalHour(hour: number, tz?: string | null, now = new Date()): Date {
  const p = zonedParts(now, tz);
  const off = offsetMs(now, tz);
  let at = Date.UTC(p.year, p.month - 1, p.day, hour, 0, 0) - off;
  if (at <= now.getTime()) at += 24 * 3600_000;
  return new Date(at);
}

/** Inside working hours [from, to)? from > to wraps over midnight (22 → 6). */
export function withinHours(from: number | null | undefined, to: number | null | undefined, tz?: string | null, now = new Date()) {
  if (from == null || to == null || from === to) return true;
  const h = hourInTz(now, tz);
  return from < to ? h >= from && h < to : h >= from || h < to;
}

/** "fa-IR" time in the zone, with the date when it is not today. */
export function faDateTime(date: Date | string | number, tz?: string | null, now = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const zone = safeTz(tz);
  const sameDay = startOfDayInTz(zone, d).getTime() === startOfDayInTz(zone, now).getTime();
  const time = d.toLocaleTimeString("fa-IR", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
  if (sameDay) return time;
  const day = d.toLocaleDateString("fa-IR", { timeZone: zone, month: "short", day: "numeric" });
  return `${day}، ${time}`;
}
