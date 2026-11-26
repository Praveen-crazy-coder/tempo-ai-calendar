// Wall-clock time helpers. All times inside the app are server-local strings "YYYY-MM-DDTHH:mm".

const pad = (n) => String(n).padStart(2, "0");

export const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function toLocal(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function toDateKey(date) {
  return toLocal(date).slice(0, 10);
}

/** Parse "YYYY-MM-DD", "YYYY-MM-DDTHH:mm[:ss]" (local) or any ISO string with offset. */
export function parse(value) {
  if (value instanceof Date) return new Date(value);
  if (typeof value !== "string" || !value) throw new Error(`Invalid time: ${value}`);
  const s = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid time: ${value}`);
  return d;
}

export const ms = (value) => parse(value).getTime();

export function addMinutes(date, minutes) {
  return new Date(parse(date).getTime() + minutes * 60000);
}

export function addDays(date, days) {
  const d = parse(date);
  d.setDate(d.getDate() + days);
  return d;
}

export function startOfDay(date) {
  const d = parse(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Monday 00:00 of the week containing date. */
export function startOfWeek(date) {
  const d = startOfDay(date);
  const dow = (d.getDay() + 6) % 7; // Mon=0
  d.setDate(d.getDate() - dow);
  return d;
}

export function minutesBetween(a, b) {
  return Math.round((ms(b) - ms(a)) / 60000);
}

export function overlaps(aStart, aEnd, bStart, bEnd) {
  return ms(aStart) < ms(bEnd) && ms(bStart) < ms(aEnd);
}

export function isWeekend(date) {
  const day = parse(date).getDay();
  return day === 0 || day === 6;
}

export function hhmm(date) {
  const d = parse(date);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function human(date) {
  return parse(date).toLocaleString("en-GB", {
    weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function humanRange(start, end) {
  const sameDay = toDateKey(start) === toDateKey(end);
  return sameDay ? `${human(start)}–${hhmm(end)}` : `${human(start)} → ${human(end)}`;
}
