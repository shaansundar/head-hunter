/**
 * Timezone helpers. Every schedule and date window uses Asia/Kolkata (IST, UTC+05:30, no DST).
 */
export const TZ = "Asia/Kolkata";
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

/** Wall-clock parts of `date` in IST. */
export function istParts(date: Date = new Date()): ZonedParts {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: shifted.getUTCDay(),
  };
}

/** The instant for an IST wall-clock time. */
export function fromIST(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second) - IST_OFFSET_MS);
}

/** Midnight IST of the day containing `date`. */
export function startOfDayIST(date: Date = new Date()): Date {
  const p = istParts(date);
  return fromIST(p.year, p.month, p.day);
}

/** Monday 00:00 IST of the week containing `date`. */
export function startOfWeekIST(date: Date = new Date()): Date {
  const start = startOfDayIST(date);
  const weekday = istParts(date).weekday;
  const sinceMonday = (weekday + 6) % 7;
  return new Date(start.getTime() - sinceMonday * DAY_MS);
}

/** First day of the month (IST) containing `date`. */
export function startOfMonthIST(date: Date = new Date()): Date {
  const p = istParts(date);
  return fromIST(p.year, p.month, 1);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

/** YYYY-MM-DD in IST. */
export function istDateKey(date: Date = new Date()): string {
  const p = istParts(date);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function formatIST(date: Date, opts: Intl.DateTimeFormatOptions = {}): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TZ,
    dateStyle: "medium",
    timeStyle: "short",
    ...opts,
  }).format(date);
}

/** Hour/minute/weekday of `date` in an arbitrary IANA zone (used for recipient business hours). */
export function zonedParts(date: Date, timeZone: string): ZonedParts {
  if (timeZone === TZ) return istParts(date);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    weekday: "short",
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: weekdays.indexOf(parts.weekday ?? "Sun"),
  };
}

export interface TimeWindow {
  /** Inclusive start hour (0-23), local to `tz`. */
  startHour: number;
  /** Exclusive end hour (1-24). */
  endHour: number;
  /** Allowed weekdays (0 = Sunday). Empty or undefined = every day. */
  days?: number[];
  tz?: string;
}

export function isWithinWindow(date: Date, w: TimeWindow): boolean {
  const p = zonedParts(date, w.tz ?? TZ);
  if (w.days && w.days.length > 0 && !w.days.includes(p.weekday)) return false;
  const h = p.hour + p.minute / 60;
  return h >= w.startHour && h < w.endHour;
}

/** Next instant at or after `from` that falls inside the window (scans in 15-minute steps, up to 8 days). */
export function nextWindowStart(from: Date, w: TimeWindow): Date | null {
  if (isWithinWindow(from, w)) return from;
  const step = 15 * 60_000;
  const aligned = new Date(Math.ceil(from.getTime() / step) * step);
  for (let t = aligned.getTime(); t < from.getTime() + 8 * DAY_MS; t += step) {
    const d = new Date(t);
    if (isWithinWindow(d, w)) return d;
  }
  return null;
}

/** "2 Dec, 14:05" in IST, for messages. */
export function fmtIST(date: Date): string {
  const p = istParts(date);
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][p.month - 1];
  return `${p.day} ${mon}, ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}
