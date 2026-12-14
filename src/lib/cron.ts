import { parseReminderDateTime, validTimezone } from './reminder-time'

export class CronInputError extends Error {}
type Field = { values: number[]; wildcard: boolean }
export type CronExpression = { minute: Field; hour: Field; day: Field; month: Field; weekday: Field; expression: string }

function field(raw: string, minimum: number, maximum: number, sunday = false): Field {
  const result = new Set<number>()
  for (const part of raw.split(',')) {
    const pieces = part.split('/')
    if (pieces.length > 2) throw new CronInputError('Invalid cron step')
    const base = pieces[0]!
    const stepText = pieces[1]
    if (stepText !== undefined && !/^\d+$/.test(stepText)) throw new CronInputError('Invalid cron step')
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isSafeInteger(step) || step < 1 || step > maximum - minimum + 1) throw new CronInputError('Cron step is out of range')
    let start: number, end: number
    if (base === '*') { start = minimum; end = maximum }
    else if (/^\d+-\d+$/.test(base)) [start, end] = base.split('-').map(Number) as [number, number]
    else if (/^\d+$/.test(base)) { start = Number(base); end = stepText === undefined ? start : maximum }
    else throw new CronInputError('Use numeric cron fields, *, lists, ranges, or steps')
    if (start < minimum || end > maximum || start > end) throw new CronInputError('Cron field is out of range')
    for (let value = start; value <= end; value += step) result.add(sunday && value === 7 ? 0 : value)
  }
  if (!result.size) throw new CronInputError('Cron field cannot be empty')
  return { values: [...result].sort((a, b) => a - b), wildcard: raw === '*' || raw.startsWith('*/') }
}

/** Standard numeric five-field cron. Day-of-month/day-of-week use OR when both
 * are restricted; Sunday accepts both 0 and 7. Seconds and @aliases are rejected. */
export function parseCronExpression(expression: string): CronExpression {
  if (expression.length > 200) throw new CronInputError('Cron expression is too long')
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) throw new CronInputError('Provide five cron fields: minute hour day month weekday')
  const [minute, hour, day, month, weekday] = parts as [string, string, string, string, string]
  return { minute: field(minute, 0, 59), hour: field(hour, 0, 23), day: field(day, 1, 31), month: field(month, 1, 12), weekday: field(weekday, 0, 7, true), expression: parts.join(' ') }
}

function localDate(date: Date, timezone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  const values = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]))
  return { year: values.year!, month: values.month!, day: values.day!, hour: values.hour!, minute: values.minute! }
}

/** Strictly after `after`, evaluated in the customer's timezone. Missing spring
 * wall times are skipped. A folded autumn wall time fires at its first occurrence
 * only, which avoids firing a daily workflow twice during the repeated hour. */
export function nextCronOccurrence(expression: string | CronExpression, timezone: string, after: Date): Date {
  if (!validTimezone(timezone)) throw new CronInputError('Use a valid IANA timezone')
  if (!Number.isFinite(after.getTime())) throw new CronInputError('Invalid schedule reference time')
  const cron = typeof expression === 'string' ? parseCronExpression(expression) : expression
  const initial = localDate(after, timezone)
  const firstDay = Date.UTC(initial.year, initial.month - 1, initial.day)
  for (let offset = 0; offset <= 366 * 8; offset++) {
    const day = new Date(firstDay + offset * 86_400_000)
    const year = day.getUTCFullYear(), month = day.getUTCMonth() + 1, date = day.getUTCDate()
    if (!cron.month.values.includes(month)) continue
    const dom = cron.day.values.includes(date), dow = cron.weekday.values.includes(day.getUTCDay())
    const matches = cron.day.wildcard || cron.weekday.wildcard ? dom && dow : dom || dow
    if (!matches) continue
    const prefix = `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${date.toString().padStart(2, '0')}T`
    for (const hour of cron.hour.values) for (const minute of cron.minute.values) {
      if (offset === 0 && (hour < initial.hour || (hour === initial.hour && minute <= initial.minute))) continue
      const result = parseReminderDateTime(`${prefix}${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`, timezone)
      if (result && result.getTime() > after.getTime()) return result
    }
  }
  throw new CronInputError('Cron expression has no occurrence within eight years')
}

/** Reject schedules that can issue adjacent expensive agent turns too quickly.
 * Minute spacing is checked across adjacent selected hours and midnight as well
 * as within each hour; restricted dates cannot make these gaps shorter. */
export function validateCronExpression(expression: string, timezone: string, now = new Date(), minimumMinutes = 5): { expression: string; nextRunAt: Date } {
  const cron = parseCronExpression(expression)
  const minutes = cron.minute.values
  for (let i = 1; i < minutes.length; i++) {
    if (minutes[i]! - minutes[i - 1]! < minimumMinutes) throw new CronInputError(`Cron workflows must be at least ${minimumMinutes} minutes apart`)
  }
  const hours = cron.hour.values
  const adjacentHours = hours.some((hour, index) => index > 0 && hour - hours[index - 1]! === 1)
    || (hours.includes(0) && hours.includes(23))
  if (adjacentHours && 60 - minutes[minutes.length - 1]! + minutes[0]! < minimumMinutes) {
    throw new CronInputError(`Cron workflows must be at least ${minimumMinutes} minutes apart`)
  }
  return { expression: cron.expression, nextRunAt: nextCronOccurrence(cron, timezone, now) }
}
