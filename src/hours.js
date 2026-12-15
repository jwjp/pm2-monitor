const PATTERN = /^([0-7](?:[-,][0-7])*) (\d{2}):(\d{2})-(\d{2}):(\d{2})$/;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Parses "1-5 08:00-20:00" (cron weekdays, 0 and 7 are Sunday; the end time is
 * exclusive and may be 24:00). Returns null when invalid.
 */
export function parseBusinessHours(text) {
  const match = PATTERN.exec(text);
  if (!match) return null;

  const days = new Set();
  for (const part of match[1].split(',')) {
    const [from, to = from, ...rest] = part.split('-').map(Number);
    if (rest.length > 0 || from > to) return null;
    for (let day = from; day <= to; day += 1) days.add(day % 7);
  }

  const [startHour, startMinute, endHour, endMinute] = match.slice(2).map(Number);
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  if (startMinute > 59 || endMinute > 59 || end > 24 * 60 || start >= end) return null;
  return { days, start, end };
}

export function isWithinHours({ days, start, end }, date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return days.has(WEEKDAYS.indexOf(parts.weekday)) && minute >= start && minute < end;
}
