import { Inject, Injectable } from '@nestjs/common'
import { ENV, Env } from '../../config/env'
import { PrismaService } from '../../database/prisma.service'
import type { Prisma } from '../../generated/prisma/client'
import { releasedResult } from '../patient-records/records.logic'
import { CareRecord, HiType, hiTypesFor } from './fhir'

// Care contexts as a Health Information Provider: one per signed consultation at a branch whose HFR facility is
// enabled as HIP. What a care context holds follows the patient app's release rules exactly (decision 2 of the
// ABDM plan): signed consultations, their notes and latest vitals, issued prescriptions, and results a clinician
// has reviewed. Nothing else is selected here, so nothing else can be shared.

export interface CareContext {
  encounterId: string
  /** The care context's referenceNumber at ABDM: the consultation's own reference, unique in the organisation. */
  reference: string
  display: string
  hiTypes: HiType[]
  branchId: string
  facilityId: string
  signedAt: Date
}

const notes = { orderBy: { signedAt: 'asc' }, select: { title: true, sections: true, signedAt: true, addenda: { orderBy: { createdAt: 'asc' }, select: { text: true, createdAt: true } } } } as const
const vitals = {
  orderBy: { recordedAt: 'desc' },
  take: 1,
  select: { systolic: true, diastolic: true, pulse: true, respiration: true, temperatureF: true, spo2: true, weightKg: true, heightCm: true, bloodSugar: true, recordedAt: true },
} as const
const prescriptions = {
  orderBy: { createdAt: 'asc' },
  select: {
    id: true,
    reference: true,
    status: true,
    createdAt: true,
    indication: true,
    prescriberName: true,
    registration: true,
    items: {
      orderBy: { position: 'asc' },
      select: { name: true, strength: true, form: true, route: true, dose: true, frequency: true, food: true, durationDays: true, quantity: true, refills: true, instructions: true },
    },
  },
} as const
const orders = {
  where: { status: 'reviewed' },
  orderBy: { createdAt: 'asc' },
  select: {
    id: true, reference: true, kind: true, category: true, title: true, status: true, createdAt: true, resultSummary: true, resultFlag: true, reviewOutcome: true,
    events: { where: { action: 'reviewed' }, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
  },
} as const

@Injectable()
export class AbdmCareContextsService {
  constructor(private readonly prisma: PrismaService, @Inject(ENV) private readonly env: Env) {}

  /** A patient's care contexts at the organisation's HIP-enabled branches, newest first. */
  async forPatient(orgId: string, patientId: string, branchId?: string): Promise<CareContext[]> {
    return this.contexts(orgId, { patientId, ...(branchId ? { branchId } : {}) })
  }

  /** The care contexts among these encounters; an encounter that may not be shared is left out. */
  async forEncounters(orgId: string, encounterIds: readonly string[]): Promise<CareContext[]> {
    if (!encounterIds.length) return []
    return this.contexts(orgId, { id: { in: [...encounterIds] } })
  }

  private async contexts(orgId: string, where: Prisma.EncounterWhereInput): Promise<CareContext[]> {
    const facilities = await this.prisma.abdmFacility.findMany({ where: { orgId, hipEnabled: true }, select: { branchId: true, facilityId: true } })
    if (!facilities.length) return []
    const facilityOf = new Map(facilities.map((f) => [f.branchId, f.facilityId]))
    const rows = await this.prisma.encounter.findMany({
      where: { AND: [where, { orgId, status: 'signed', branchId: { in: [...facilityOf.keys()] } }] },
      orderBy: [{ signedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true, reference: true, type: true, branchId: true, signedAt: true,
        practitioner: { select: { displayName: true } },
        signedBy: { select: { fullName: true } },
        vitals: vitals,
        _count: { select: { prescriptions: true } },
        orders: { where: { status: 'reviewed', resultSummary: { not: null }, events: { some: { action: 'reviewed' } } }, select: { id: true } },
      },
    })
    return rows.flatMap((row) => {
      if (!row.signedAt) return []
      const types = hiTypesFor({ prescriptions: Array(row._count.prescriptions), results: row.orders, vitals: row.vitals[0] ?? null })
      return [{
        encounterId: row.id,
        reference: row.reference,
        display: this.display(row.type, row.signedAt, row.practitioner?.displayName ?? row.signedBy?.fullName ?? null),
        hiTypes: types,
        branchId: row.branchId,
        facilityId: facilityOf.get(row.branchId)!,
        signedAt: row.signedAt,
      }]
    })
  }

  /** Everything one care context may share, ready for the FHIR builders; null when it may not be shared. */
  async record(orgId: string, encounterId: string): Promise<CareRecord | null> {
    const row = await this.prisma.encounter.findFirst({
      where: { id: encounterId, orgId, status: 'signed' },
      select: {
        id: true, reference: true, type: true, reason: true, startedAt: true, signedAt: true, branchId: true,
        organisation: { select: { displayName: true } },
        practitioner: { select: { id: true, displayName: true, credentials: true } },
        signedBy: { select: { id: true, fullName: true } },
        patient: { select: { id: true, mrn: true, fullName: true, gender: true, dateOfBirth: true, mobile: true } },
        diagnoses: { where: { status: 'active' }, orderBy: { recordedAt: 'asc' }, select: { name: true, icd: true, snomed: true, verification: true, severity: true, description: true } },
        notes,
        vitals,
        prescriptions,
        orders,
      },
    })
    if (!row?.signedAt) return null
    const facility = await this.prisma.abdmFacility.findFirst({ where: { orgId, branchId: row.branchId, hipEnabled: true }, select: { facilityId: true } })
    if (!facility) return null
    const clinician = row.practitioner
      ? { id: row.practitioner.id, name: row.practitioner.displayName, qualification: row.practitioner.credentials }
      : { id: row.signedBy?.id ?? row.id, name: row.signedBy?.fullName ?? 'Clinician', qualification: null }
    return {
      organisation: { name: row.organisation.displayName, facilityId: facility.facilityId },
      patient: { id: row.patient.id, mrn: row.patient.mrn, name: row.patient.fullName, gender: row.patient.gender, birthDate: row.patient.dateOfBirth.toISOString().slice(0, 10), mobile: row.patient.mobile },
      encounter: { id: row.id, reference: row.reference, type: row.type, reason: row.reason, startedAt: row.startedAt, signedAt: row.signedAt },
      clinician,
      diagnoses: row.diagnoses,
      notes: row.notes.map((note) => ({
        title: note.title,
        sections: note.sections as Array<{ heading: string; body: string }>,
        signedAt: note.signedAt,
        addenda: note.addenda.map((a) => ({ text: a.text, at: a.createdAt })),
      })),
      vitals: row.vitals[0] ?? null,
      prescriptions: row.prescriptions.map((rx) => ({
        id: rx.id,
        reference: rx.reference,
        status: rx.status,
        issuedAt: rx.createdAt,
        indication: rx.indication,
        prescriber: { name: rx.prescriberName, registration: rx.registration },
        items: rx.items,
      })),
      results: row.orders.flatMap((order) => {
        const reviewedAt = order.events[0]?.createdAt ?? null
        const released = releasedResult(order, reviewedAt)
        if (!released || !reviewedAt) return []
        return [{ id: order.id, reference: order.reference, kind: order.kind, category: order.category, title: order.title, summary: released.summary, flag: released.flag, orderedAt: order.createdAt, reviewedAt }]
      }),
    }
  }

  // "Follow-up · 18 Dec 2026 · Dr. Kiran Mehta": what the patient sees for this visit in their PHR app.
  private display(type: string, signedAt: Date, clinician: string | null) {
    const date = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: this.env.CLINIC_TIMEZONE }).format(signedAt)
    return [type, date, clinician].filter(Boolean).join(' · ').slice(0, 200)
  }
}
