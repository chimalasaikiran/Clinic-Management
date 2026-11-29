import { Inject, Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { isUniqueViolation } from '../../database/prisma-errors'
import { PrismaService } from '../../database/prisma.service'
import { addDays, localDate, localMinute, minuteToTime, timeToMinute, weekdayOf, zonedInstant } from '../scheduling/clinic-time'
import { arrivalStatus, departureProblem, expectedStartMinute, isOpenShift, isTimed, LATE_GRACE_MINUTES, workedMinutes } from './attendance.logic'
import { AttendanceRepository, AttendanceRow, LeaveRow } from './attendance.repository'
import type { CorrectAttendanceInput, CreateLeaveInput, RecordAttendanceInput } from './staff.schemas'
import { StaffService } from './staff.service'

const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`)
const isoOf = (date: Date) => date.toISOString().slice(0, 10)
const timeOf = (minute: number | null) => (minute === null ? null : minuteToTime(minute))
const shiftOf = (row: AttendanceRow) => ({ date: isoOf(row.date), arrivalMinute: row.arrivalMinute, departureMinute: row.departureMinute })

// A check-out must close a shift of a believable length.
function checkShift(arrivalMinute: number | null, departureMinute: number | null) {
  if (departureMinute === null) return
  if (arrivalMinute === null) throw unprocessable('CHECK_OUT_INVALID', 'Only a present or late record has a check-out time.')
  const problem = departureProblem(arrivalMinute, departureMinute)
  if (problem) throw unprocessable('CHECK_OUT_INVALID', problem)
}

const alreadyRecorded = () => conflict('ATTENDANCE_EXISTS', 'Attendance for this branch is already recorded today.')
const alreadyCheckedOut = () => conflict('ALREADY_CHECKED_OUT', 'This record has changed or is already checked out. Reload to see it.')

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attendance: AttendanceRepository,
    private readonly staff: StaffService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private isOpen(row: AttendanceRow, now = new Date()) {
    return isOpenShift(shiftOf(row), now, this.env.CLINIC_TIMEZONE)
  }

  private view(row: AttendanceRow) {
    return {
      id: row.id,
      date: isoOf(row.date),
      status: row.status,
      time: timeOf(row.arrivalMinute),
      checkOutTime: timeOf(row.departureMinute),
      workedMinutes: row.arrivalMinute === null || row.departureMinute === null ? null : workedMinutes(row.arrivalMinute, row.departureMinute),
      source: row.checkedInAt ? ('app' as const) : ('manual' as const),
      // Only a self check-in is expected to be checked out; it is missing once the longest shift has passed.
      missingCheckOut: !!row.checkedInAt && row.arrivalMinute !== null && row.departureMinute === null && !this.isOpen(row),
      note: row.note,
      branch: row.branch,
      recordedBy: row.recordedBy.fullName,
      recordedAt: row.createdAt.toISOString(),
      version: row.version,
      corrections: row.corrections.map((entry) => ({
        id: entry.id,
        fromStatus: entry.fromStatus,
        toStatus: entry.toStatus,
        fromTime: timeOf(entry.fromMinute),
        toTime: timeOf(entry.toMinute),
        fromCheckOutTime: timeOf(entry.fromDepartureMinute),
        toCheckOutTime: timeOf(entry.toDepartureMinute),
        reason: entry.reason,
        by: entry.correctedBy.fullName,
        at: entry.createdAt.toISOString(),
      })),
    }
  }

  // One month of records and the counts per status for it.
  async month(orgId: string, staffId: string, month: string, branchId?: string) {
    await this.staff.find(orgId, staffId)
    const from = asDate(`${month}-01`)
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1))
    const rows = await this.attendance.month(staffId, from, to, branchId)
    const counts = { present: 0, late: 0, absent: 0, leave: 0, unavailable: 0 }
    for (const row of rows) counts[row.status] += 1
    return { month, counts, records: rows.map((row) => this.view(row)) }
  }

  async record(orgId: string, staffId: string, actorUserId: string, input: RecordAttendanceInput, client: ClientInfo) {
    await this.staff.find(orgId, staffId)
    if (!(await this.attendance.staffBranch(staffId, input.branchId))) throw unprocessable('BRANCH_NOT_ASSIGNED', 'This person is not assigned to that branch. Assign the branch first.')
    if (input.date > localDate(new Date(), this.env.CLINIC_TIMEZONE)) throw unprocessable('DATE_IN_FUTURE', 'Attendance can only be recorded for today or earlier.')
    const arrivalMinute = isTimed(input.status) ? timeToMinute(input.time!) : null
    const departureMinute = input.checkOutTime ? timeToMinute(input.checkOutTime) : null
    checkShift(arrivalMinute, departureMinute)
    try {
      const { id } = await this.attendance.create({
        staffId,
        branchId: input.branchId,
        date: asDate(input.date),
        status: input.status,
        arrivalMinute,
        departureMinute,
        note: input.note,
        recordedById: actorUserId,
      })
      await this.audit.record({ action: 'staff.attendance_recorded', entityType: 'staff', entityId: staffId, orgId, actorUserId, details: { date: input.date, status: input.status } }, client)
      return this.view((await this.attendance.find(staffId, id))!)
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('ATTENDANCE_EXISTS', 'Attendance is already recorded for this person, branch and date. Correct the existing record instead.')
      throw error
    }
  }

  async correct(orgId: string, staffId: string, id: string, actorUserId: string, input: CorrectAttendanceInput, client: ClientInfo) {
    await this.staff.find(orgId, staffId)
    const current = await this.attendance.find(staffId, id)
    if (!current) throw notFound('Attendance record not found.')
    const arrivalMinute = isTimed(input.status) ? timeToMinute(input.time!) : null
    let departureMinute: number | null
    if (input.checkOutTime === undefined) departureMinute = arrivalMinute === null ? null : current.departureMinute
    else departureMinute = input.checkOutTime === null ? null : timeToMinute(input.checkOutTime)
    checkShift(arrivalMinute, departureMinute)
    await this.prisma.transaction(async (tx) => {
      if ((await this.attendance.correct(tx, id, input.version, { status: input.status, arrivalMinute, departureMinute })) === 0) {
        throw conflict('ATTENDANCE_CHANGED', 'Someone else corrected this record first. Reload to see the latest values.')
      }
      await this.attendance.addCorrection(tx, { attendanceId: id, fromStatus: current.status, toStatus: input.status, fromMinute: current.arrivalMinute, toMinute: arrivalMinute, fromDepartureMinute: current.departureMinute, toDepartureMinute: departureMinute, reason: input.reason, correctedById: actorUserId })
      await this.audit.record({ action: 'staff.attendance_corrected', entityType: 'staff', entityId: staffId, orgId, actorUserId, details: { date: isoOf(current.date), from: current.status, to: input.status } }, client, tx)
    })
    return this.view((await this.attendance.find(staffId, id))!)
  }

  // What the signed-in person needs to check in or out now: their branches, today's records and any shift that
  // can still be closed, which after a night shift is yesterday's.
  async today(orgId: string, membershipId: string) {
    const zone = this.env.CLINIC_TIMEZONE
    const now = new Date()
    const date = localDate(now, zone)
    const base = { date, timeZone: zone, lateAfterMinutes: LATE_GRACE_MINUTES }
    const person = await this.attendance.ownStaff(orgId, membershipId)
    if (!person) return { ...base, linked: false, active: false, branches: [], open: [] }
    const [rows, hours] = await Promise.all([this.attendance.between(person.id, asDate(addDays(date, -1)), asDate(date)), this.attendance.hoursOn(membershipId, weekdayOf(date))])
    const branches = person.branches
      .filter((entry) => entry.branch.status === 'active')
      .map(({ isPrimary, branch }) => {
        const record = rows.find((row) => row.branch.id === branch.id && isoOf(row.date) === date)
        const expected = expectedStartMinute(hours.filter((window) => window.branchId === branch.id))
        return { id: branch.id, name: branch.name, primary: isPrimary, expectedStart: timeOf(expected), record: record ? this.view(record) : null }
      })
    return { ...base, linked: true, active: person.status === 'active', branches, open: rows.filter((row) => this.isOpen(row, now)).map((row) => this.view(row)) }
  }

  async checkIn(orgId: string, membershipId: string, actorUserId: string, branchId: string, client: ClientInfo) {
    const person = await this.ownActiveStaff(orgId, membershipId)
    const assigned = person.branches.find((entry) => entry.branch.id === branchId)
    if (!assigned) throw unprocessable('BRANCH_NOT_ASSIGNED', 'You are not assigned to that branch. Ask your administrator to assign it.')
    if (assigned.branch.status !== 'active') throw unprocessable('BRANCH_NOT_ACTIVE', 'That branch is not open for check-in.')

    const zone = this.env.CLINIC_TIMEZONE
    const now = new Date()
    const date = localDate(now, zone)
    const arrivalMinute = localMinute(now, zone)
    const hours = await this.attendance.hoursOn(membershipId, weekdayOf(date))
    const status = arrivalStatus(arrivalMinute, expectedStartMinute(hours.filter((window) => window.branchId === branchId)))
    try {
      const id = await this.prisma.transaction(async (tx) => {
        await this.attendance.lockStaff(tx, person.id)
        const todays = await this.attendance.between(person.id, asDate(date), asDate(date), tx)
        if (todays.some((row) => row.branch.id === branchId)) throw alreadyRecorded()
        const elsewhere = todays.find((row) => this.isOpen(row, now))
        if (elsewhere) throw conflict('CHECK_OUT_FIRST', `You are still checked in at ${elsewhere.branch.name}. Check out there first.`)
        const created = await this.attendance.create({ staffId: person.id, branchId, date: asDate(date), status, arrivalMinute, checkedInAt: now, recordedById: actorUserId }, tx)
        await this.audit.record({ action: 'staff.checked_in', entityType: 'staff', entityId: person.id, orgId, actorUserId, details: { date, status, time: minuteToTime(arrivalMinute) } }, client, tx)
        return created.id
      })
      return this.view((await this.attendance.find(person.id, id))!)
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyRecorded()
      throw error
    }
  }

  async checkOut(orgId: string, membershipId: string, actorUserId: string, recordId: string, client: ClientInfo) {
    const person = await this.ownActiveStaff(orgId, membershipId)
    const current = await this.attendance.find(person.id, recordId)
    if (!current) throw notFound('Attendance record not found.')
    if (current.departureMinute !== null) throw alreadyCheckedOut()
    const now = new Date()
    if (!this.isOpen(current, now)) throw unprocessable('CHECK_OUT_CLOSED', 'This record can no longer be checked out from the app. Ask your administrator to add the check-out time.')
    const departureMinute = localMinute(now, this.env.CLINIC_TIMEZONE)
    await this.prisma.transaction(async (tx) => {
      if ((await this.attendance.checkOut(tx, recordId, current.version, departureMinute)) === 0) throw alreadyCheckedOut()
      await this.audit.record({ action: 'staff.checked_out', entityType: 'staff', entityId: person.id, orgId, actorUserId, details: { date: isoOf(current.date), time: minuteToTime(departureMinute) } }, client, tx)
    })
    return this.view((await this.attendance.find(person.id, recordId))!)
  }

  private async ownActiveStaff(orgId: string, membershipId: string) {
    const person = await this.attendance.ownStaff(orgId, membershipId)
    if (!person) throw unprocessable('NO_STAFF_RECORD', 'Your account is not linked to a staff record. Ask your administrator.')
    if (person.status !== 'active') throw unprocessable('STAFF_NOT_ACTIVE', 'Your staff record is not active. Ask your administrator.')
    return person
  }

  private leaveView(row: LeaveRow) {
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      startDate: isoOf(row.startDate),
      endDate: isoOf(row.endDate),
      startTime: row.startMinute === null ? null : minuteToTime(row.startMinute),
      endTime: row.endMinute === null ? null : minuteToTime(row.endMinute),
      branch: row.branch,
      reason: row.reason,
      status: row.status,
      createdBy: row.createdBy.fullName,
      createdAt: row.createdAt.toISOString(),
      cancelledBy: row.cancelledBy?.fullName ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
    }
  }

  async leaves(orgId: string, staffId: string) {
    await this.staff.find(orgId, staffId)
    return (await this.attendance.leaves(staffId)).map((row) => this.leaveView(row))
  }

  // Records leave or a block. While scheduled it removes the person's bookable slots; appointments already
  // booked in the window are reported back so the desk can move them, never cancelled automatically.
  async createLeave(orgId: string, staffId: string, actorUserId: string, input: CreateLeaveInput, client: ClientInfo) {
    const person = await this.staff.find(orgId, staffId)
    if (input.branchId && !person.branches.some((entry) => entry.branch.id === input.branchId)) {
      throw unprocessable('BRANCH_NOT_ASSIGNED', 'This person is not assigned to that branch.')
    }
    const startMinute = input.startTime ? timeToMinute(input.startTime) : null
    const endMinute = input.endTime ? timeToMinute(input.endTime) : null
    const { id } = await this.attendance.createLeave({
      staffId,
      kind: input.kind,
      title: input.title,
      startDate: asDate(input.startDate),
      endDate: asDate(input.endDate),
      startMinute,
      endMinute,
      branchId: input.branchId,
      reason: input.reason,
      createdById: actorUserId,
    })
    await this.audit.record({ action: 'staff.leave_created', entityType: 'staff', entityId: staffId, orgId, actorUserId, details: { kind: input.kind, from: input.startDate, to: input.endDate } }, client)

    const zone = this.env.CLINIC_TIMEZONE
    let affected = 0
    if (person.membershipId) {
      const appointments = await this.attendance.affectedAppointments(person.membershipId, zonedInstant(input.startDate, 0, zone), zonedInstant(addDays(input.endDate, 1), 0, zone), input.branchId)
      affected = appointments.filter((entry) => startMinute === null || (localMinute(entry.startsAt, zone) < endMinute! && localMinute(entry.endsAt, zone) > startMinute)).length
    }
    return { leave: this.leaveView((await this.attendance.findLeave(staffId, id))!), affectedAppointments: affected }
  }

  async cancelLeave(orgId: string, staffId: string, id: string, actorUserId: string, client: ClientInfo) {
    await this.staff.find(orgId, staffId)
    if (!(await this.attendance.findLeave(staffId, id))) throw notFound('Leave not found.')
    if ((await this.attendance.cancelLeave(id, actorUserId)) === 0) throw conflict('LEAVE_CLOSED', 'This leave is already cancelled.')
    await this.audit.record({ action: 'staff.leave_cancelled', entityType: 'staff', entityId: staffId, orgId, actorUserId }, client)
    return this.leaveView((await this.attendance.findLeave(staffId, id))!)
  }
}
