import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AbdmCareContextsService } from '../../src/modules/abdm/care-contexts.service'
import { buildBundle } from '../../src/modules/abdm/fhir'
import { localDate } from '../../src/modules/scheduling/clinic-time'
import { Browser, createOwner, resetState, startApp, stopApp, TestContext } from './helpers'

let ctx: TestContext
let careContexts: AbdmCareContextsService

beforeAll(async () => {
  ctx = await startApp()
  careContexts = ctx.app.get(AbdmCareContextsService)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
})

const FACILITY = 'IN2810014366'
const NAPROXEN = { medicineCode: 'naproxen', name: 'Naproxen Sodium', strength: '250 mg', form: 'Tablet', route: 'Oral', drugClass: 'nsaid', dose: 1, frequency: 'Twice daily (1-0-1)', frequencyPerDay: 2, food: 'After food', durationDays: 5, indication: 'Low back pain' }
const HBA1C = { code: 'LAB-HBA1C-01', name: 'Glycated Hemoglobin (HbA1c)', category: 'Laboratory', loinc: '4548-4', destination: 'In-house laboratory', priority: 'Routine (Outpatient OPD)' }

async function clinic(email = 'owner@aura.test') {
  const { browser, orgId } = await createOwner(ctx, email)
  const as = (b: Browser) => ({
    get: (url: string) => b.get(url).set('X-Org-Id', orgId),
    post: (url: string) => b.post(url).set('X-Org-Id', orgId),
    patch: (url: string) => b.patch(url).set('X-Org-Id', orgId),
    put: (url: string) => b.put(url).set('X-Org-Id', orgId),
  })
  const owner = as(browser)
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  const membershipId = (await owner.get('/v1/practitioners/candidates').expect(200)).body.data[0].membershipId
  const practitioner = (await owner.post('/v1/practitioners').send({ membershipId, displayName: 'Dr. Rahul Mehta', credentials: 'MBBS, MD', specialty: 'Cardiology', department: 'Cardiology', slotMinutes: 30 }).expect(201)).body.data
  await owner.put(`/v1/practitioners/${practitioner.id}/availability`).send({ windows: Array.from({ length: 7 }, (_, weekday) => ({ branchId, weekday, start: '00:00', end: '24:00' })) }).expect(200)
  const patient = (await owner.post('/v1/patients').send({ title: 'Ms.', fullName: 'Ananya Sharma', mobile: '9845211029', pinCode: '500084', dateOfBirth: '1992-04-18', gender: 'female', homeBranchId: branchId }).expect(201)).body.data
  return { owner, orgId, branchId, practitioner, patient }
}

type Clinic = Awaited<ReturnType<typeof clinic>>

// The facility row as the ABDM admin page leaves it once the branch's HFR ID is saved.
async function hipFacility(c: Clinic, hipEnabled = true) {
  const userId = (await ctx.prisma.membership.findFirstOrThrow({ where: { orgId: c.orgId }, select: { userId: true } })).userId
  await ctx.prisma.abdmFacility.create({ data: { orgId: c.orgId, branchId: c.branchId, facilityId: FACILITY, hipEnabled, hiuEnabled: false, createdById: userId } })
}

// A consultation from arrival to signature, with what each test asks for along the way.
async function consultation(c: Clinic, extras: { vitals?: boolean; prescription?: boolean; order?: 'reviewed' | 'resulted'; sign?: boolean } = {}) {
  const appointment = (await c.owner.post('/v1/appointments').send({ patientId: c.patient.id, practitionerId: c.practitioner.id, branchId: c.branchId, date: localDate(new Date(), 'Asia/Kolkata'), channel: 'walk_in', waitingQueue: true, arrivedNow: true, reason: 'Chest discomfort review' }).expect(201)).body.data
  const encounter = (await c.owner.post('/v1/encounters').send({ appointmentId: appointment.id }).expect(201)).body.data
  await c.owner.patch(`/v1/encounters/${encounter.id}`).send({ chiefComplaint: 'Exertional chest tightness', subjective: 'Staff-only draft text', plan: 'ECG and review', version: encounter.version }).expect(200)
  await c.owner.post(`/v1/patients/${c.patient.id}/diagnoses`).send({ encounterId: encounter.id, icd: 'I20.9', name: 'Angina pectoris, unspecified', description: 'Exertional symptoms, stable pattern.' }).expect(201)
  if (extras.vitals) await c.owner.post(`/v1/patients/${c.patient.id}/vitals`).send({ encounterId: encounter.id, systolic: 132, diastolic: 84, pulse: 78, respiration: 16, temperatureF: 98.4, spo2: 98, weightKg: 64.2, heightCm: 168 }).expect(201)
  if (extras.prescription) await c.owner.post(`/v1/patients/${c.patient.id}/prescriptions`).send({ encounterId: encounter.id, indication: 'Back pain', precautionAcknowledged: true, items: [NAPROXEN] }).expect(201)
  if (extras.order) {
    const order = (await c.owner.post(`/v1/patients/${c.patient.id}/orders`).send({ encounterId: encounter.id, indication: 'Diabetes follow-up', items: [HBA1C] }).expect(201)).body.data
    await c.owner.post(`/v1/orders/${order.id}/collect`).send({ note: 'EDTA tube' }).expect(200)
    await c.owner.post(`/v1/orders/${order.id}/result`).send({ summary: 'HbA1c 6.1%', flag: 'normal' }).expect(200)
    if (extras.order === 'reviewed') await c.owner.post(`/v1/orders/${order.id}/review`).send({ outcome: 'normal', note: 'Within target; continue current plan.' }).expect(200)
  }
  if (extras.sign !== false) await c.owner.post(`/v1/encounters/${encounter.id}/sign`).expect(200)
  return encounter as { id: string; reference: string }
}

describe('care contexts as HIP', () => {
  it('offers only signed consultations at a HIP-enabled branch', async () => {
    const c = await clinic()
    const signed = await consultation(c)
    await consultation(c, { sign: false })
    expect(await careContexts.forPatient(c.orgId, c.patient.id)).toEqual([])

    await hipFacility(c)
    const contexts = await careContexts.forPatient(c.orgId, c.patient.id)
    expect(contexts).toEqual([expect.objectContaining({ encounterId: signed.id, reference: signed.reference, facilityId: FACILITY, hiTypes: ['OPConsultation'] })])
    expect(contexts[0]!.display).toMatch(/Dr\. Rahul Mehta$/)

    await ctx.prisma.abdmFacility.updateMany({ where: { orgId: c.orgId }, data: { hipEnabled: false } })
    expect(await careContexts.forPatient(c.orgId, c.patient.id)).toEqual([])
    expect(await careContexts.record(c.orgId, signed.id)).toBeNull()
  })

  it('shares what the patient app releases and nothing more', async () => {
    const c = await clinic()
    await hipFacility(c)
    const visit = await consultation(c, { vitals: true, prescription: true, order: 'resulted' })
    const [context] = await careContexts.forPatient(c.orgId, c.patient.id)
    // The result is recorded but not yet reviewed, so it is not offered.
    expect(context!.hiTypes).toEqual(['OPConsultation', 'Prescription', 'WellnessRecord'])

    const record = (await careContexts.record(c.orgId, visit.id))!
    expect(record).toMatchObject({
      organisation: { facilityId: FACILITY },
      patient: { name: 'Ananya Sharma', gender: 'female', birthDate: '1992-04-18' },
      clinician: { name: 'Dr. Rahul Mehta', qualification: 'MBBS, MD' },
      diagnoses: [expect.objectContaining({ icd: 'I20.9' })],
      results: [],
    })
    expect(record.prescriptions[0]!.items[0]).toMatchObject({ name: 'Naproxen Sodium', quantity: 10 })
    for (const hiType of context!.hiTypes) {
      const text = JSON.stringify(buildBundle(hiType, record))
      expect(text).not.toContain('Staff-only draft text')
      expect(text).not.toContain('HbA1c')
    }
  })

  it('adds a result once a clinician has reviewed it, without the reviewer’s note', async () => {
    const c = await clinic()
    await hipFacility(c)
    const visit = await consultation(c, { order: 'reviewed' })
    expect((await careContexts.forPatient(c.orgId, c.patient.id))[0]!.hiTypes).toEqual(['OPConsultation', 'DiagnosticReport'])
    const record = (await careContexts.record(c.orgId, visit.id))!
    expect(record.results).toEqual([expect.objectContaining({ kind: 'lab', summary: 'HbA1c 6.1%', flag: 'normal' })])
    expect(JSON.stringify(buildBundle('DiagnosticReport', record))).not.toContain('Within target')
  })

  it('keeps organisations apart', async () => {
    const a = await clinic('owner@aura.test')
    await hipFacility(a)
    const visit = await consultation(a)
    const b = await clinic('owner@other.test')
    expect(await careContexts.forPatient(b.orgId, a.patient.id)).toEqual([])
    expect(await careContexts.record(b.orgId, visit.id)).toBeNull()
  })
})
