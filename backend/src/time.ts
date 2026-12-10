export const defaultTimezone = 'Europe/Moscow';
const dayMs = 86_400_000;

export interface ScheduleTime {
  timezone: string;
  hour: number;
  minute: number;
}

export function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function shiftDate(day: string, days: number): string {
  if (!isDate(day)) throw new RangeError('Укажите дату в формате ГГГГ-ММ-ДД.');
  return new Date(Date.parse(day + 'T00:00:00Z') + days * dayMs).toISOString().slice(0, 10);
}

function localParts(date: Date, timezone: string) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  const day = `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}:${parts.second}`;
  return { day, time, offsetMs: Date.parse(`${day}T${time}Z`) - Math.floor(date.getTime() / 1000) * 1000 };
}

export function localDate(date: Date, timezone: string): string {
  return localParts(date, timezone).day;
}

export function localStamp(date: Date, timezone: string): string {
  const { day, time, offsetMs } = localParts(date, timezone);
  const offset = Math.abs(Math.trunc(offsetMs / 60_000));
  const hours = String(Math.floor(offset / 60)).padStart(2, '0');
  const minutes = String(offset % 60).padStart(2, '0');
  return `${day}T${time}${offsetMs < 0 ? '-' : '+'}${hours}:${minutes}`;
}

export function localMidnight(day: string, timezone: string): Date {
  const wallTime = Date.parse(day + 'T00:00:00Z');
  const earlierOffset = localParts(new Date(wallTime - dayMs), timezone).offsetMs;
  const laterOffset = localParts(new Date(wallTime + dayMs), timezone).offsetMs;
  const earlier = new Date(wallTime - earlierOffset);
  const later = new Date(wallTime - laterOffset);
  // An overlap uses the first midnight. A skipped midnight uses the offset before the change.
  return localParts(earlier, timezone).time === '00:00:00' ? earlier
    : localParts(later, timezone).time === '00:00:00' ? later : earlier;
}

export function dueDate(now: Date, schedule: ScheduleTime, previous: string | null): string | null {
  const { day, time } = localParts(now, schedule.timezone);
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  return minutes >= schedule.hour * 60 + schedule.minute && (!previous || day > previous) ? day : null;
}

export function timestamp(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(value)) return NaN;
  const hasTime = value.length > 10;
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(value.slice(10));
  return Date.parse(hasTime && !hasZone ? value + 'Z' : value);
}
