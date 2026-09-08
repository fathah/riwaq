export type Recurrence = 'daily' | 'weekly' | 'monthly' | 'yearly'

type CalendarTime = { year: number; month: number; day: number; hour: number; minute: number; second: number }
const formatters = new Map<string, Intl.DateTimeFormat>()

export function validTimezone(timezone: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(); return true } catch { return false }
}

function calendarTime(date: Date, timezone: string): CalendarTime {
  let formatter = formatters.get(timezone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
    if (formatters.size >= 100) formatters.clear()
    formatters.set(timezone, formatter)
  }
  return Object.fromEntries(formatter.formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)])) as CalendarTime
}

function utc(time: CalendarTime): number {
  return Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second)
}

/** Resolve a wall-clock time without depending on the server's timezone.
 * Repeated autumn hours choose the first occurrence. Nonexistent spring times
 * are rejected for new reminders; recurrences shift forward across that gap. */
function fromCalendar(time: CalendarTime, timezone: string, shiftGap = false): Date | null {
  const target = utc(time)
  const offsets = new Set<number>()
  for (const delta of [-36, 0, 36]) {
    const sample = target + delta * 3_600_000
    offsets.add(utc(calendarTime(new Date(sample), timezone)) - sample)
  }
  const matches: number[] = []
  const shifted: Array<{ instant: number; difference: number }> = []
  for (const offset of offsets) {
    const instant = target - offset
    const difference = utc(calendarTime(new Date(instant), timezone)) - target
    if (difference === 0) matches.push(instant)
    else if (difference > 0) shifted.push({ instant, difference })
  }
  if (matches.length) return new Date(Math.min(...matches))
  if (shiftGap && shifted.length) return new Date(shifted.sort((a, b) => a.difference - b.difference)[0]!.instant)
  return null
}

/** Accept an explicit offset or local ISO date/time. Date-only means 09:00 in
 * the supplied timezone. Invalid calendar dates and DST gaps are rejected. */
export function parseReminderDateTime(value: string, timezone = 'UTC'): Date | null {
  if (!validTimezone(timezone)) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value)
  if (!match) return null
  const time: CalendarTime = {
    year: Number(match[1]), month: Number(match[2]), day: Number(match[3]),
    hour: match[4] === undefined ? 9 : Number(match[4]), minute: Number(match[5] ?? 0), second: Number(match[6] ?? 0),
  }
  if (time.year < 100 || time.month < 1 || time.month > 12 || time.day < 1 ||
      time.day > new Date(Date.UTC(time.year, time.month, 0)).getUTCDate() ||
      time.hour > 23 || time.minute > 59 || time.second > 59) return null
  if (match[8]) {
    if (match[8] !== 'Z') {
      const [hours, minutes] = match[8].slice(1).split(':').map(Number)
      if (hours! > 23 || minutes! > 59) return null
    }
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) ? parsed : null
  }
  const parsed = fromCalendar(time, timezone)
  if (parsed && match[7]) parsed.setUTCMilliseconds(Number(match[7].padEnd(3, '0')))
  return parsed
}

/** Advance from the original schedule, preserving wall-clock time, month-end
 * intent, and leap-day intent even after retries or skipped occurrences. */
export function nextReminderOccurrence(anchor: Date, recurrence: Recurrence, after: Date, timezone = 'UTC'): Date {
  const initial = calendarTime(anchor, timezone)
  const at = (n: number): Date => {
    const time = { ...initial }
    if (recurrence === 'daily' || recurrence === 'weekly') {
      const day = new Date(Date.UTC(initial.year, initial.month - 1, initial.day + n * (recurrence === 'weekly' ? 7 : 1)))
      time.year = day.getUTCFullYear(); time.month = day.getUTCMonth() + 1; time.day = day.getUTCDate()
    } else {
      const month = initial.month - 1 + (recurrence === 'monthly' ? n : n * 12)
      time.year = initial.year + Math.floor(month / 12)
      time.month = month % 12 + 1
      time.day = Math.min(initial.day, new Date(Date.UTC(time.year, time.month, 0)).getUTCDate())
    }
    const result = fromCalendar(time, timezone, true)
    if (!result) throw new Error('could not resolve next reminder occurrence')
    result.setUTCMilliseconds(anchor.getUTCMilliseconds())
    return result
  }
  let low = 1, high = 1
  while (at(high).getTime() <= after.getTime()) high *= 2
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (at(middle).getTime() <= after.getTime()) low = middle + 1
    else high = middle
  }
  return at(low)
}
