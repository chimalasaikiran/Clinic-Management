import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addDays, localDate } from '../../src/modules/scheduling/clinic-time'
import { Browser, createOwner, PASSWORD, resetState, signIn, startApp, stopApp, TestContext } from './helpers'

let ctx: TestContext

beforeAll(async () => {
  ctx = await startApp()
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
})

const today = () => localDate(new Date(), 'Asia/Kolkata')

// A clinic with two branches, and nurses who can sign in and have their own staff record.
async function clinic() {
  const { browser, orgId } = await createOwner(ctx)
  const as = (b: Browser) => ({
    get: (url: string) => b.get(url).set('X-Org-Id', orgId),
    post: (url: string) => b.post(url).set('X-Org-Id', orgId),
    put: (url: string) => b.put(url).set('X-Org-Id', orgId),
    patch: (url: string) => b.patch(url).set('X-Org-Id', orgId),
  })
  const owner = as(browser)
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  const secondId = (await ctx.prisma.branch.create({ data: { orgId, code: 'KDP', name: 'Kondapur Clinic', city: 'Hyderabad', state: 'Telangana' } })).id
  const roleId = ((await owner.get('/v1/roles').expect(200)).body.data as Array<{ id: string; name: string }>).find((role) => role.name === 'Nurse')!.id

  const nurse = async (fullName: string, email: string, branchIds = [branchId, secondId]) => {
    const staff = (await owner.post('/v1/staff').send({ type: 'staff', fullName, department: 'Nursing', designation: 'Staff Nurse' }).expect(201)).body.data
    await owner.put(`/v1/staff/${staff.id}/branches`).send({ branchIds, primaryBranchId: branchIds[0] }).expect(200)
    await owner.post(`/v1/staff/${staff.id}/invite`).send({ email, roleIds: [roleId] }).expect(200)
    await ctx.browser().post('/v1/invitations/accept-new').send({ token: ctx.mail.lastInvitationToken(email), fullName, password: PASSWORD }).expect(201)
    const session = ctx.browser()
    await signIn(session, email)
    return { staffId: staff.id as string, ...as(session) }
  }
  return { owner, orgId, branchId, secondId, nurse }
}

describe('staff check-in and check-out', () => {
  it('records both at the server time, and the administrator sees them', async () => {
    const c = await clinic()
    const priya = await c.nurse('Priya Sharma', 'priya@aura.test')

    const before = (await priya.get('/v1/me/attendance/today').expect(200)).body.data
    expect(before).toMatchObject({ linked: true, active: true, date: today(), open: [] })
    expect(before.branches).toMatchObject([{ id: c.branchId, primary: true, record: null, expectedStart: null }, { id: c.secondId, record: null }])

    // A time or date sent by the phone is ignored.
    const record = (await priya.post('/v1/me/attendance/check-in').send({ branchId: c.branchId, time: '00:01', date: '2020-01-01' }).expect(201)).body.data
    expect(record).toMatchObject({ date: today(), status: 'present', source: 'app', recordedBy: 'Priya Sharma', checkOutTime: null, workedMinutes: null, missingCheckOut: false })
    expect((await priya.get('/v1/me/attendance/today').expect(200)).body.data.open).toMatchObject([{ id: record.id }])

    const closed = (await priya.post('/v1/me/attendance/check-out').send({ recordId: record.id }).expect(200)).body.data
    expect(closed.checkOutTime).toMatch(/^\d{2}:\d{2}$/)
    expect(closed.workedMinutes).toBeLessThanOrEqual(1)
    expect((await priya.get('/v1/me/attendance/today').expect(200)).body.data.open).toEqual([])
    expect((await priya.post('/v1/me/attendance/check-out').send({ recordId: record.id }).expect(409)).body.error.code).toBe('ALREADY_CHECKED_OUT')
    expect((await priya.post('/v1/me/attendance/check-in').send({ branchId: c.branchId }).expect(409)).body.error.code).toBe('ATTENDANCE_EXISTS')

    const ledger = (await c.owner.get(`/v1/staff/${priya.staffId}/attendance?month=${today().slice(0, 7)}`).expect(200)).body.data
    expect(ledger.records).toMatchObject([{ id: record.id, checkOutTime: closed.checkOutTime, source: 'app' }])
    expect(await ctx.prisma.auditLog.count({ where: { entityId: priya.staffId, action: { in: ['staff.checked_in', 'staff.checked_out'] } } })).toBe(2)
  })

  it('keeps one open shift at a time, even when requests arrive together', async () => {
    const c = await clinic()
    const priya = await c.nurse('Priya Sharma', 'priya@aura.test')
    const send = (branchId: string) => priya.post('/v1/me/attendance/check-in').send({ branchId })

    const results = await Promise.all([send(c.branchId), send(c.secondId)])
    expect(results.map((result) => result.status).sort()).toEqual([201, 409])
    expect(results.find((result) => result.status === 409)!.body.error.code).toBe('CHECK_OUT_FIRST')
    expect(await ctx.prisma.attendanceRecord.count({ where: { staffId: priya.staffId } })).toBe(1)

    // After checking out, the other branch can be used.
    const first = results.find((result) => result.status === 201)!.body.data
    await priya.post('/v1/me/attendance/check-out').send({ recordId: first.id }).expect(200)
    await send(first.branch.id === c.branchId ? c.secondId : c.branchId).expect(201)
  })

  it('acts only on the caller’s own record and assigned branches', async () => {
    const c = await clinic()
    const priya = await c.nurse('Priya Sharma', 'priya@aura.test')
    const deepa = await c.nurse('Deepa Rao', 'deepa@aura.test', [c.branchId])
    const record = (await priya.post('/v1/me/attendance/check-in').send({ branchId: c.branchId }).expect(201)).body.data

    await deepa.post('/v1/me/attendance/check-out').send({ recordId: record.id }).expect(404)
    expect((await deepa.post('/v1/me/attendance/check-in').send({ branchId: c.secondId }).expect(422)).body.error.code).toBe('BRANCH_NOT_ASSIGNED')
    // The owner has a login but no staff record.
    expect((await c.owner.post('/v1/me/attendance/check-in').send({ branchId: c.branchId }).expect(422)).body.error.code).toBe('NO_STAFF_RECORD')
    expect((await c.owner.get('/v1/me/attendance/today').expect(200)).body.data).toMatchObject({ linked: false, branches: [] })

    await ctx.prisma.staffMember.update({ where: { id: deepa.staffId }, data: { status: 'inactive' } })
    expect((await deepa.post('/v1/me/attendance/check-in').send({ branchId: c.branchId }).expect(422)).body.error.code).toBe('STAFF_NOT_ACTIVE')
    await ctx.browser().post('/v1/me/attendance/check-in').set('X-Org-Id', c.orgId).send({ branchId: c.branchId }).expect(401)
  })

  it('does not overwrite an administrator’s entry, and leaves an old shift for them to close', async () => {
    const c = await clinic()
    const priya = await c.nurse('Priya Sharma', 'priya@aura.test')
    await c.owner.post(`/v1/staff/${priya.staffId}/attendance`).send({ branchId: c.branchId, date: today(), status: 'leave' }).expect(201)
    expect((await priya.post('/v1/me/attendance/check-in').send({ branchId: c.branchId }).expect(409)).body.error.code).toBe('ATTENDANCE_EXISTS')

    const old = (await c.owner.post(`/v1/staff/${priya.staffId}/attendance`).send({ branchId: c.branchId, date: addDays(today(), -2), status: 'present', time: '09:00' }).expect(201)).body.data
    expect(old).toMatchObject({ source: 'manual', missingCheckOut: false })
    expect((await priya.post('/v1/me/attendance/check-out').send({ recordId: old.id }).expect(422)).body.error.code).toBe('CHECK_OUT_CLOSED')
  })

  it('lets an administrator add, keep, correct and remove a check-out', async () => {
    const c = await clinic()
    const priya = await c.nurse('Priya Sharma', 'priya@aura.test')
    const day = addDays(today(), -1)
    const base = `/v1/staff/${priya.staffId}/attendance`
    expect((await c.owner.post(base).send({ branchId: c.branchId, date: day, status: 'present', time: '09:00', checkOutTime: '08:00' }).expect(422)).body.error.code).toBe('CHECK_OUT_INVALID')
    await c.owner.post(base).send({ branchId: c.branchId, date: day, status: 'absent', checkOutTime: '17:00' }).expect(422)

    const record = (await c.owner.post(base).send({ branchId: c.branchId, date: day, status: 'present', time: '09:00' }).expect(201)).body.data
    const correct = (body: Record<string, unknown>) => c.owner.patch(`${base}/${record.id}`).send({ status: 'present', time: '09:00', reason: 'Confirmed with the shift supervisor.', ...body })

    const added = (await correct({ checkOutTime: '17:30', version: 1 }).expect(200)).body.data
    expect(added).toMatchObject({ checkOutTime: '17:30', workedMinutes: 510, corrections: [{ fromCheckOutTime: null, toCheckOutTime: '17:30' }] })
    expect((await correct({ status: 'late', time: '09:30', version: 2 }).expect(200)).body.data).toMatchObject({ checkOutTime: '17:30', workedMinutes: 480 })
    expect((await correct({ checkOutTime: null, version: 3 }).expect(200)).body.data).toMatchObject({ checkOutTime: null, workedMinutes: null })
    expect((await correct({ status: 'absent', time: undefined, version: 4 }).expect(200)).body.data).toMatchObject({ time: null, checkOutTime: null })
  })
})
