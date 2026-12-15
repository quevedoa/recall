/*
 * Wall-clock time in a named time zone, using only Intl (no tz library). Reminders are planned in the
 * person's local time ("Friday at 9:00") and stored as UTC milliseconds.
 */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The wall-clock date and time in `tz` at instant `ms`. */
export function localParts(ms: number, tz: string): LocalParts & { second: number } {
  const get = (parts: Intl.DateTimeFormatPart[], type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const parts = formatter(tz).formatToParts(new Date(ms));
  return {
    year: get(parts, "year"),
    month: get(parts, "month"),
    day: get(parts, "day"),
    hour: get(parts, "hour"),
    minute: get(parts, "minute"),
    second: get(parts, "second"),
  };
}

/** How far `tz` is ahead of UTC at instant `ms`, in milliseconds. */
function offsetAt(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which the clock in `tz` reads the given wall time. A time skipped by a DST change lands
 * just after the gap; a time that occurs twice picks the first.
 */
export function zonedToUtc(p: LocalParts, tz: string): number {
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const first = wall - offsetAt(wall, tz);
  const second = wall - offsetAt(first, tz);
  if (first === second) return first;
  // Across a DST change: prefer whichever guess actually reads as the wall time, else the later one (a gap).
  const reads = (t: number) => {
    const q = localParts(t, tz);
    return q.hour === p.hour && q.minute === p.minute && q.day === p.day;
  };
  if (reads(Math.min(first, second))) return Math.min(first, second);
  if (reads(Math.max(first, second))) return Math.max(first, second);
  return Math.max(first, second);
}

const pad = (n: number) => String(n).padStart(2, "0");

export function isoDate(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function weekday(year: number, month: number, day: number): string {
  return WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]!;
}

/** "Mon 2026-12-14 21:30" in `tz`. */
export function describeNow(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${weekday(p.year, p.month, p.day)} ${isoDate(p.year, p.month, p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** The next `days` local dates starting today, as "Mon 2026-12-14", so a model can read dates off it. */
export function calendar(ms: number, tz: string, days: number): string[] {
  const p = localParts(ms, tz);
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
    const [y, m, dd] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    out.push(`${weekday(y, m, dd)} ${isoDate(y, m, dd)}`);
  }
  return out;
}

/** Parses "YYYY-MM-DD" into a real calendar date, or null. */
export function parseDate(s: string | null | undefined): { year: number; month: number; day: number } | null {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*$/.exec(s ?? "");
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day };
}

/** Parses 24-hour "HH:MM" (also "H:MM"), or null. */
export function parseTime(s: string | null | undefined): { hour: number; minute: number } | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(s ?? "");
  if (!m) return null;
  const [hour, minute] = [Number(m[1]), Number(m[2])];
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}
