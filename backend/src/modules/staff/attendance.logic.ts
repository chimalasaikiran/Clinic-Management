import { minuteToTime, zonedInstant } from '../scheduling/clinic-time'

// A self check-in counts as late this long after the person's own hours start.
export const LATE_GRACE_MINUTES = 15
// The longest shift that can be recorded. A check-out may fall after midnight, but not later than this.
export const MAX_SHIFT_MINUTES = 16 * 60

export const isTimed = (status: string) => status === 'present' || status === 'late'

// The first of the day's consulting windows; null for someone with no personal hours that day.
export function expectedStartMinute(windows: ReadonlyArray<{ startMinute: number }>): number | null {
  return windows.length ? Math.min(...windows.map((window) => window.startMinute)) : null
}

export function arrivalStatus(arrivalMinute: number, expectedStart: number | null): 'present' | 'late' {
  return expectedStart !== null && arrivalMinute > expectedStart + LATE_GRACE_MINUTES ? 'late' : 'present'
}

// Both are local clock minutes, so a departure earlier than the arrival is on the next day.
export const workedMinutes = (arrivalMinute: number, departureMinute: number) => (departureMinute - arrivalMinute + 1440) % 1440

export function departureProblem(arrivalMinute: number, departureMinute: number): string | null {
  if (workedMinutes(arrivalMinute, departureMinute) <= MAX_SHIFT_MINUTES) return null
  return `A check-out at ${minuteToTime(departureMinute)} after a check-in at ${minuteToTime(arrivalMinute)} is more than ${MAX_SHIFT_MINUTES / 60} hours. Check both times.`
}

// An arrival with no departure can still be checked out until the longest shift has passed.
export function isOpenShift(record: { date: string; arrivalMinute: number | null; departureMinute: number | null }, now: Date, timeZone: string) {
  if (record.arrivalMinute === null || record.departureMinute !== null) return false
  const elapsed = now.getTime() - zonedInstant(record.date, record.arrivalMinute, timeZone).getTime()
  return elapsed >= 0 && elapsed <= MAX_SHIFT_MINUTES * 60_000
}
