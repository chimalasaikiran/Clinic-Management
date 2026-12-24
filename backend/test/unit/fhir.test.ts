import { describe, expect, it } from 'vitest'
import { Bundle, buildBundle, CareRecord, HI_TYPES, hiTypesFor } from '../../src/modules/abdm/fhir'
import { summariseBundle } from '../../src/modules/abdm/hiu.logic'

const NOW = new Date('2026-12-20T06:30:00.000Z')

function record(overrides: Partial<CareRecord> = {}): CareRecord {
  return {
    organisation: { name: 'Riverside Physiotherapy', facilityId: 'IN0410000123' },
    patient: { id: 'p-1', mrn: 'PT-000042', name: 'Asha Rao', gender: 'female', birthDate: '1990-04-12', mobile: '9876543210' },
    encounter: { id: 'e-1', reference: 'EN-000101', type: 'Follow-up', reason: 'Lower back pain', startedAt: new Date('2026-12-18T04:00:00Z'), signedAt: new Date('2026-12-18T04:40:00Z') },
    clinician: { id: 'pr-1', name: 'Dr. Kiran Mehta', qualification: 'MPT' },
    diagnoses: [{ name: 'Low back pain', icd: 'M54.5', snomed: '279039007', verification: 'Confirmed', severity: 'Moderate', description: 'Mechanical, no red flags' }],
    notes: [{ title: 'Consultation note', sections: [{ heading: 'Plan', body: 'Core strengthening, review in two weeks.' }], signedAt: new Date('2026-12-18T04:40:00Z'), addenda: [] }],
    vitals: { recordedAt: new Date('2026-12-18T04:05:00Z'), systolic: 122, diastolic: 78, pulse: 72, respiration: 16, temperatureF: 98.4, spo2: 98, weightKg: 61.5, heightCm: 162, bloodSugar: null },
    prescriptions: [{
      id: 'rx-1',
      reference: 'RX-000077',
      status: 'active',
      issuedAt: new Date('2026-12-18T04:38:00Z'),
      indication: 'Pain relief',
      prescriber: { name: 'Dr. Kiran Mehta', registration: 'KMC-12345' },
      items: [{ name: 'Paracetamol', strength: '500 mg', form: 'Tablet', route: 'Oral', dose: '1 tablet', frequency: 'Twice a day', food: 'After food', durationDays: 5, quantity: 10, refills: 0, instructions: '' }],
    }],
    results: [{ id: 'o-1', reference: 'OR-000012', kind: 'lab', category: 'Haematology', title: 'Complete blood count', summary: 'Within normal limits', flag: 'normal', orderedAt: new Date('2026-12-18T04:30:00Z'), reviewedAt: new Date('2026-12-19T09:00:00Z') }],
    ...overrides,
  }
}

const resources = (bundle: Bundle, type: string) => bundle.entry.filter((e) => e.resource.resourceType === type).map((e) => e.resource)
const composition = (bundle: Bundle) => bundle.entry[0]!.resource as Record<string, any>

// Every urn:uuid reference anywhere in the bundle must point at an entry of the same bundle.
function danglingReferences(bundle: Bundle) {
  const urls = new Set(bundle.entry.map((e) => e.fullUrl))
  const found: string[] = []
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'reference' && typeof inner === 'string' && !urls.has(inner)) found.push(inner)
        else walk(inner)
      }
    }
  }
  walk(bundle.entry.map((e) => e.resource))
  return found
}

describe('ABDM FHIR document bundles', () => {
  it('offers each type only when the consultation holds something for it', () => {
    expect(hiTypesFor(record())).toEqual(['OPConsultation', 'Prescription', 'DiagnosticReport', 'WellnessRecord'])
    expect(hiTypesFor(record({ prescriptions: [], results: [], vitals: null }))).toEqual(['OPConsultation'])
  })

  it.each(HI_TYPES)('builds a well-formed %s document', (hiType) => {
    const bundle = buildBundle(hiType, record(), NOW)
    expect(bundle).toMatchObject({ resourceType: 'Bundle', type: 'document', timestamp: NOW.toISOString(), meta: { versionId: '1', profile: ['https://nrces.in/ndhm/fhir/r4/StructureDefinition/DocumentBundle'] } })
    expect(bundle.identifier.value).toBe(bundle.id)
    expect(composition(bundle)).toMatchObject({ resourceType: 'Composition', status: 'final', date: '2026-12-18T04:40:00.000Z' })
    expect(composition(bundle).author).toHaveLength(1)
    expect(danglingReferences(bundle)).toEqual([])
    expect(new Set(bundle.entry.map((e) => e.fullUrl)).size).toBe(bundle.entry.length)
    for (const entry of bundle.entry.slice(1)) expect(entry.fullUrl).toBe(`urn:uuid:${entry.resource.id}`)
    expect(resources(bundle, 'Patient')).toHaveLength(1)
    expect(resources(bundle, 'Organization')).toEqual([expect.objectContaining({ identifier: [expect.objectContaining({ system: 'https://facility.ndhm.gov.in', value: 'IN0410000123' })] })])
    for (const section of composition(bundle).section) expect(section.entry.length).toBeGreaterThan(0)
  })

  // What Clinic OS sends as HIP, it reads back as HIU with the same record type and date.
  it.each(HI_TYPES)('reads its own %s document back by type', (hiType) => {
    expect(summariseBundle(buildBundle(hiType, record(), NOW))).toMatchObject({ hiType, recordDate: new Date('2026-12-18T04:40:00.000Z') })
  })

  it('codes the OP consultation as the NRCeS profile does', () => {
    const bundle = buildBundle('OPConsultation', record(), NOW)
    const doc = composition(bundle)
    expect(doc.meta.profile).toEqual(['https://nrces.in/ndhm/fhir/r4/StructureDefinition/OPConsultRecord'])
    expect(doc.type.coding).toEqual([{ system: 'http://snomed.info/sct', code: '371530004', display: 'Clinical consultation report' }])
    expect(doc.section.map((s: any) => s.code.coding[0].code)).toEqual(['422843007', '425044008', '721912009', '371530004'])
    const [complaint, diagnosis] = resources(bundle, 'Condition') as any[]
    expect(complaint.code).toEqual({ text: 'Lower back pain' })
    expect(diagnosis.code.coding.map((c: any) => c.code)).toEqual(['279039007', 'M54.5'])
    expect(diagnosis.verificationStatus.coding[0].code).toBe('confirmed')
    const [note] = resources(bundle, 'DocumentReference') as any[]
    expect(Buffer.from(note.content[0].attachment.data, 'base64').toString('utf8')).toContain('Core strengthening')
  })

  it('writes each prescribed medicine as a MedicationRequest with its dosage', () => {
    const bundle = buildBundle('Prescription', record(), NOW)
    expect(composition(bundle).type.coding[0].code).toBe('440545006')
    const [request] = resources(bundle, 'MedicationRequest') as any[]
    expect(request).toMatchObject({ status: 'active', intent: 'order', medicationCodeableConcept: { text: 'Paracetamol 500 mg Tablet' }, authoredOn: '2026-12-18T04:38:00.000Z' })
    expect(request.dosageInstruction[0].text).toBe('1 tablet, Twice a day; After food; for 5 days')
    const prescriber = bundle.entry.find((e) => e.fullUrl === request.requester.reference)!.resource as any
    expect(prescriber.identifier).toEqual([expect.objectContaining({ value: 'KMC-12345' })])
    expect(buildBundle('Prescription', record({ prescriptions: [{ ...record().prescriptions[0]!, status: 'discontinued' }] }), NOW).entry.some((e) => (e.resource as any).status === 'stopped')).toBe(true)
  })

  it('carries a reviewed result with its interpretation', () => {
    const bundle = buildBundle('DiagnosticReport', record({ results: [{ ...record().results[0]!, flag: 'critical' }] }), NOW)
    const [report] = resources(bundle, 'DiagnosticReport') as any[]
    expect(report).toMatchObject({ status: 'final', conclusion: 'Within normal limits', code: { text: 'Complete blood count' } })
    expect(report.meta.profile[0]).toMatch(/DiagnosticReportLab$/)
    const [observation] = resources(bundle, 'Observation') as any[]
    expect(observation.interpretation[0].coding[0].code).toBe('AA')
  })

  it('groups vitals into the wellness sections with LOINC codes and UCUM units', () => {
    const bundle = buildBundle('WellnessRecord', record({ vitals: { ...record().vitals!, bloodSugar: 110 } }), NOW)
    expect(composition(bundle).type).toEqual({ text: 'Wellness Record' })
    expect(composition(bundle).section.map((s: any) => s.title)).toEqual(['Vital Signs', 'Body Measurement', 'General Assessment'])
    const observations = resources(bundle, 'Observation') as any[]
    const bp = observations.find((o) => o.code.coding[0].code === '85354-9')
    expect(bp.component.map((c: any) => [c.code.coding[0].code, c.valueQuantity.value, c.valueQuantity.code])).toEqual([['8480-6', 122, 'mm[Hg]'], ['8462-4', 78, 'mm[Hg]']])
    expect(observations.find((o) => o.code.coding[0].code === '8310-5').valueQuantity).toEqual({ value: 98.4, unit: '°F', system: 'http://unitsofmeasure.org', code: '[degF]' })
    expect(observations).toHaveLength(8)
  })

  it('never carries more than the record it was given', () => {
    const text = JSON.stringify(buildBundle('OPConsultation', record({ prescriptions: [], results: [], vitals: null, notes: [] }), NOW))
    expect(text).not.toMatch(/Paracetamol|Complete blood count|85354-9/)
  })
})
