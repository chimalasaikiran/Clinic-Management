import { describe, expect, it } from 'vitest'
import { arrivalStatus, departureProblem, expectedStartMinute, isOpenShift, workedMinutes } from '../../src/modules/staff/attendance.logic'
import { timeToMinute, zonedInstant } from '../../src/modules/scheduling/clinic-time'

const IST = 'Asia/Kolkata'
const at = (date: string, time: string) => zonedInstant(date, timeToMinute(time), IST)
const open = (date: string, time: string) => ({ date, arrivalMinute: timeToMinute(time), departureMinute: null })

describe('late arrivals', () => {
  it('allows fifteen minutes after the first window of the day', () => {
    const start = expectedStartMinute([{ startMinute: timeToMinute('17:00') }, { startMinute: timeToMinute('09:00') }])
    expect(start).toBe(timeToMinute('09:00'))
    expect(arrivalStatus(timeToMinute('08:30'), start)).toBe('present')
    expect(arrivalStatus(timeToMinute('09:15'), start)).toBe('present')
    expect(arrivalStatus(timeToMinute('09:16'), start)).toBe('late')
  })

  it('never marks someone without personal hours as late', () => {
    expect(expectedStartMinute([])).toBeNull()
    expect(arrivalStatus(timeToMinute('23:00'), null)).toBe('present')
  })
})

describe('shift length', () => {
  it('measures a shift, including one that passes midnight', () => {
    expect(workedMinutes(timeToMinute('09:00'), timeToMinute('17:30'))).toBe(510)
    expect(workedMinutes(timeToMinute('20:00'), timeToMinute('06:00'))).toBe(600)
    expect(workedMinutes(timeToMinute('09:00'), timeToMinute('09:00'))).toBe(0)
  })

  it('refuses a shift longer than sixteen hours, such as a mistyped check-out', () => {
    expect(departureProblem(timeToMinute('06:00'), timeToMinute('22:00'))).toBeNull()
    expect(departureProblem(timeToMinute('09:00'), timeToMinute('08:00'))).toContain('more than 16 hours')
  })
})

describe('open shifts', () => {
  it('stays open from check-in until sixteen hours later, even on the next day', () => {
    expect(isOpenShift(open('2026-11-16', '20:00'), at('2026-11-16', '20:00'), IST)).toBe(true)
    expect(isOpenShift(open('2026-11-16', '20:00'), at('2026-11-17', '12:00'), IST)).toBe(true)
    expect(isOpenShift(open('2026-11-16', '20:00'), at('2026-11-17', '12:01'), IST)).toBe(false)
  })

  it('is not open before the arrival, after a check-out or without an arrival', () => {
    expect(isOpenShift(open('2026-11-16', '09:00'), at('2026-11-16', '08:59'), IST)).toBe(false)
    expect(isOpenShift({ ...open('2026-11-16', '09:00'), departureMinute: 1020 }, at('2026-11-16', '18:00'), IST)).toBe(false)
    expect(isOpenShift({ date: '2026-11-16', arrivalMinute: null, departureMinute: null }, at('2026-11-16', '18:00'), IST)).toBe(false)
  })
})
