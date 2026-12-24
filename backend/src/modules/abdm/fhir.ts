import { randomUUID } from 'node:crypto'

// FHIR R4 document bundles for ABDM health information, after the NRCeS ABDM FHIR implementation guide
// (profiles under https://nrces.in/ndhm/fhir/r4/StructureDefinition/). One care context is one signed
// consultation; each health-information type becomes its own document bundle.
//
// Only what the patient app releases goes in: signed consultations and their notes, the latest vitals of the
// visit, issued prescriptions and results a clinician has reviewed. Staff-only fields (SOAP drafts, internal
// notes, reviewer notes, lab notes) are not part of the input, so they cannot end up in a bundle.
//
// Not yet checked with the HL7 validator against the NRCeS package: the bundles are built to the profiles'
// required elements and codes as published, and the validator run belongs to the sandbox step.

export const HI_TYPES = ['OPConsultation', 'Prescription', 'DiagnosticReport', 'WellnessRecord'] as const
export type HiType = (typeof HI_TYPES)[number]

const PROFILE = 'https://nrces.in/ndhm/fhir/r4/StructureDefinition/'
const SNOMED = 'http://snomed.info/sct'
const LOINC = 'http://loinc.org'
const UCUM = 'http://unitsofmeasure.org'
const V2_0203 = 'http://terminology.hl7.org/CodeSystem/v2-0203'

export interface CareRecord {
  organisation: { name: string; facilityId: string }
  patient: { id: string; mrn: string; name: string; gender: 'male' | 'female' | 'other'; birthDate: string; mobile: string }
  encounter: { id: string; reference: string; type: string; reason: string; startedAt: Date; signedAt: Date }
  clinician: { id: string; name: string; qualification: string | null }
  diagnoses: Array<{ name: string; icd: string; snomed: string | null; verification: string; severity: string | null; description: string }>
  notes: Array<{ title: string; sections: Array<{ heading: string; body: string }>; signedAt: Date | null; addenda: Array<{ text: string; at: Date }> }>
  vitals: Vitals | null
  prescriptions: Array<{
    id: string
    reference: string
    status: 'active' | 'completed' | 'discontinued'
    issuedAt: Date
    indication: string
    prescriber: { name: string; registration: string | null }
    items: Array<{ name: string; strength: string; form: string; route: string; dose: string; frequency: string; food: string; durationDays: number; quantity: number; refills: number; instructions: string }>
  }>
  results: Array<{ id: string; reference: string; kind: 'lab' | 'imaging'; category: string; title: string; summary: string; flag: 'normal' | 'abnormal' | 'critical' | null; orderedAt: Date; reviewedAt: Date }>
}

export interface Vitals {
  recordedAt: Date
  systolic: number | null
  diastolic: number | null
  pulse: number | null
  respiration: number | null
  temperatureF: number | null
  spo2: number | null
  weightKg: number | null
  heightCm: number | null
  bloodSugar: number | null
}

type Resource = Record<string, unknown> & { resourceType: string }
export interface Bundle {
  resourceType: 'Bundle'
  id: string
  meta: { versionId: string; lastUpdated: string; profile: string[] }
  identifier: { system: string; value: string }
  type: 'document'
  timestamp: string
  entry: Array<{ fullUrl: string; resource: Resource }>
}

const hasVitals = (v: Vitals | null) => !!v && ((v.systolic !== null && v.diastolic !== null) || VITAL_SIGNS.some((sign) => v[sign.field] !== null))

/** The health-information types a consultation can offer, from what it holds. */
export function hiTypesFor(record: { prescriptions: readonly unknown[]; results: readonly unknown[]; vitals: Vitals | null }): HiType[] {
  return [
    'OPConsultation',
    ...(record.prescriptions.length ? (['Prescription'] as const) : []),
    ...(record.results.length ? (['DiagnosticReport'] as const) : []),
    ...(hasVitals(record.vitals) ? (['WellnessRecord'] as const) : []),
  ]
}

export function buildBundle(hiType: HiType, record: CareRecord, now = new Date()): Bundle {
  const doc = new DocumentBuilder(record, now)
  switch (hiType) {
    case 'OPConsultation':
      return doc.opConsultation()
    case 'Prescription':
      return doc.prescriptionRecord()
    case 'DiagnosticReport':
      return doc.diagnosticReportRecord()
    case 'WellnessRecord':
      return doc.wellnessRecord()
  }
}

// ── Vital signs: LOINC codes and UCUM units as in the NRCeS vital-signs examples ──

type VitalField = Exclude<keyof Vitals, 'recordedAt' | 'systolic' | 'diastolic'>
const VITAL_SIGNS: ReadonlyArray<{ field: VitalField; code: string; display: string; unit: string; ucum: string; section: 'Vital Signs' | 'Body Measurement' | 'General Assessment' }> = [
  { field: 'pulse', code: '8867-4', display: 'Heart rate', unit: 'beats/minute', ucum: '/min', section: 'Vital Signs' },
  { field: 'respiration', code: '9279-1', display: 'Respiratory rate', unit: 'breaths/minute', ucum: '/min', section: 'Vital Signs' },
  { field: 'temperatureF', code: '8310-5', display: 'Body temperature', unit: '°F', ucum: '[degF]', section: 'Vital Signs' },
  { field: 'spo2', code: '59408-5', display: 'Oxygen saturation in Arterial blood by Pulse oximetry', unit: '%', ucum: '%', section: 'Vital Signs' },
  { field: 'heightCm', code: '8302-2', display: 'Body height', unit: 'cm', ucum: 'cm', section: 'Body Measurement' },
  { field: 'weightKg', code: '29463-7', display: 'Body weight', unit: 'kg', ucum: 'kg', section: 'Body Measurement' },
  { field: 'bloodSugar', code: '2339-0', display: 'Glucose [Mass/volume] in Blood', unit: 'mg/dL', ucum: 'mg/dL', section: 'General Assessment' },
]
const VITAL_CATEGORY = [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs', display: 'Vital Signs' }] }]

const INTERPRETATION = {
  normal: { code: 'N', display: 'Normal' },
  abnormal: { code: 'A', display: 'Abnormal' },
  critical: { code: 'AA', display: 'Critical abnormal' },
} as const

const VERIFICATION: Record<string, string> = { confirmed: 'confirmed', provisional: 'provisional', differential: 'differential', refuted: 'refuted' }
const RX_STATUS = { active: 'active', completed: 'completed', discontinued: 'stopped' } as const

const iso = (date: Date) => date.toISOString()
const code = (system: string, value: string, display: string) => ({ coding: [{ system, code: value, display }], text: display })
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')

class DocumentBuilder {
  private readonly entries: Array<{ fullUrl: string; resource: Resource }> = []
  private readonly refs = new Map<string, string>()

  constructor(private readonly record: CareRecord, private readonly now: Date) {}

  // ── Document types ──

  opConsultation() {
    const { record } = this
    const sections = [
      this.section('Chief complaint section', '422843007', [
        this.condition(record.encounter.reason, null, null, 'confirmed', null),
        ...record.diagnoses.map((d) => this.condition(d.name, d.icd, d.snomed, d.verification, d.severity, d.description)),
      ]),
      ...(hasVitals(record.vitals) ? [this.section('Physical exam section', '425044008', this.vitalObservations())] : []),
      ...(record.prescriptions.length ? [this.section('Medication summary document', '721912009', this.medicationRequests())] : []),
      ...(record.notes.length ? [this.section('Clinical consultation report', '371530004', record.notes.map((note) => this.noteDocument(note)))] : []),
    ]
    return this.document('OPConsultRecord', code(SNOMED, '371530004', 'Clinical consultation report'), 'Consultation Report', sections)
  }

  prescriptionRecord() {
    const sections = [this.section('Prescription record', '440545006', this.medicationRequests())]
    return this.document('PrescriptionRecord', code(SNOMED, '440545006', 'Prescription record'), 'Prescription record', sections)
  }

  diagnosticReportRecord() {
    const reports = this.record.results.map((result) => this.diagnosticReport(result))
    const sections = [this.section('Diagnostic studies report', '721981007', reports)]
    return this.document('DiagnosticReportRecord', code(SNOMED, '721981007', 'Diagnostic studies report'), 'Diagnostic Report', sections)
  }

  wellnessRecord() {
    const observations = this.vitalObservationsBySection()
    const sections = [...observations].map(([title, refs]) => ({ title, entry: refs.map((reference) => ({ reference })) }))
    return this.document('WellnessRecord', { text: 'Wellness Record' }, 'Wellness Record', sections)
  }

  // ── The bundle and its shared resources ──

  private document(profile: string, type: object, title: string, sections: object[]): Bundle {
    const bundleId = randomUUID()
    const composition: Resource = {
      resourceType: 'Composition',
      meta: { versionId: '1', lastUpdated: iso(this.now), profile: [`${PROFILE}${profile}`] },
      language: 'en-IN',
      identifier: { system: 'https://ndhm.in/phr', value: randomUUID() },
      status: 'final',
      type,
      subject: { reference: this.patient(), display: this.record.patient.name },
      encounter: { reference: this.encounter() },
      date: iso(this.record.encounter.signedAt),
      author: [{ reference: this.practitioner(this.record.clinician.id, this.record.clinician.name, null, this.record.clinician.qualification), display: this.record.clinician.name }],
      title,
      custodian: { reference: this.organisation(), display: this.record.organisation.name },
      section: sections,
    }
    const fullUrl = `urn:uuid:${randomUUID()}`
    return {
      resourceType: 'Bundle',
      id: bundleId,
      meta: { versionId: '1', lastUpdated: iso(this.now), profile: [`${PROFILE}DocumentBundle`] },
      identifier: { system: 'http://hip.in', value: bundleId },
      type: 'document',
      timestamp: iso(this.now),
      entry: [{ fullUrl, resource: composition }, ...this.entries],
    }
  }

  private add(resource: Resource, key?: string) {
    if (key && this.refs.has(key)) return this.refs.get(key)!
    const fullUrl = `urn:uuid:${randomUUID()}`
    this.entries.push({ fullUrl, resource: { ...resource, id: fullUrl.slice(9) } })
    if (key) this.refs.set(key, fullUrl)
    return fullUrl
  }

  private section(title: string, snomed: string, references: string[]) {
    return { title, code: code(SNOMED, snomed, title), entry: references.map((reference) => ({ reference })) }
  }

  private patient() {
    const { patient } = this.record
    return this.add({
      resourceType: 'Patient',
      meta: { profile: [`${PROFILE}Patient`] },
      identifier: [{ type: code(V2_0203, 'MR', 'Medical record number'), system: `https://facility.ndhm.gov.in/${this.record.organisation.facilityId}`, value: patient.mrn }],
      name: [{ text: patient.name }],
      telecom: [{ system: 'phone', value: patient.mobile, use: 'mobile' }],
      gender: patient.gender,
      birthDate: patient.birthDate,
    }, 'patient')
  }

  private organisation() {
    const { organisation } = this.record
    return this.add({
      resourceType: 'Organization',
      meta: { profile: [`${PROFILE}Organization`] },
      identifier: [{ type: code(V2_0203, 'PRN', 'Provider number'), system: 'https://facility.ndhm.gov.in', value: organisation.facilityId }],
      name: organisation.name,
    }, 'organisation')
  }

  // Clinicians are named with this clinic's own identifier for them: the product holds no HPR IDs yet. A
  // prescriber is named by the registration number the prescription records, when it records one.
  private practitioner(id: string | null, name: string, registration: string | null, qualification: string | null = null) {
    const identifier = [
      ...(id ? [{ type: code(V2_0203, 'PRN', 'Provider number'), system: `https://facility.ndhm.gov.in/${this.record.organisation.facilityId}/practitioners`, value: id }] : []),
      ...(registration ? [{ type: code(V2_0203, 'MD', 'Medical License number'), value: registration }] : []),
    ]
    return this.add({
      resourceType: 'Practitioner',
      meta: { profile: [`${PROFILE}Practitioner`] },
      ...(identifier.length ? { identifier } : {}),
      name: [{ text: name }],
      ...(qualification ? { qualification: [{ code: { text: qualification } }] } : {}),
    }, `practitioner:${id ?? ''}:${registration ?? ''}:${name}`)
  }

  private encounter() {
    const { encounter } = this.record
    return this.add({
      resourceType: 'Encounter',
      meta: { profile: [`${PROFILE}Encounter`] },
      identifier: [{ system: `https://facility.ndhm.gov.in/${this.record.organisation.facilityId}/encounters`, value: encounter.reference }],
      status: 'finished',
      class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
      type: [{ text: encounter.type }],
      subject: { reference: this.patient() },
      period: { start: iso(encounter.startedAt), end: iso(encounter.signedAt) },
      reasonCode: [{ text: encounter.reason }],
    }, 'encounter')
  }

  // ── Clinical resources ──

  private condition(name: string, icd: string | null, snomed: string | null, verification: string, severity: string | null, note?: string) {
    const coding = [
      ...(snomed ? [{ system: SNOMED, code: snomed, display: name }] : []),
      ...(icd ? [{ system: 'http://hl7.org/fhir/sid/icd-10', code: icd, display: name }] : []),
    ]
    const status = VERIFICATION[verification.toLowerCase()] ?? 'unconfirmed'
    return this.add({
      resourceType: 'Condition',
      meta: { profile: [`${PROFILE}Condition`] },
      clinicalStatus: code('http://terminology.hl7.org/CodeSystem/condition-clinical', 'active', 'Active'),
      verificationStatus: code('http://terminology.hl7.org/CodeSystem/condition-ver-status', status, status[0]!.toUpperCase() + status.slice(1)),
      ...(severity ? { severity: { text: severity } } : {}),
      code: coding.length ? { coding, text: name } : { text: name },
      subject: { reference: this.patient() },
      encounter: { reference: this.encounter() },
      recordedDate: iso(this.record.encounter.signedAt),
      ...(note ? { note: [{ text: note }] } : {}),
    })
  }

  private medicationRequests() {
    return this.record.prescriptions.flatMap((rx) => {
      const requester = this.practitioner(null, rx.prescriber.name, rx.prescriber.registration)
      return rx.items.map((item) =>
        this.add({
          resourceType: 'MedicationRequest',
          meta: { profile: [`${PROFILE}MedicationRequest`] },
          identifier: [{ system: `https://facility.ndhm.gov.in/${this.record.organisation.facilityId}/prescriptions`, value: rx.reference }],
          status: RX_STATUS[rx.status],
          intent: 'order',
          medicationCodeableConcept: { text: [item.name, item.strength, item.form].filter(Boolean).join(' ') },
          subject: { reference: this.patient() },
          encounter: { reference: this.encounter() },
          authoredOn: iso(rx.issuedAt),
          requester: { reference: requester, display: rx.prescriber.name },
          ...(rx.indication ? { reasonCode: [{ text: rx.indication }] } : {}),
          dosageInstruction: [{
            text: [`${item.dose}, ${item.frequency}`, item.food, `for ${item.durationDays} day${item.durationDays === 1 ? '' : 's'}`, item.instructions].filter(Boolean).join('; '),
            ...(item.instructions ? { additionalInstruction: [{ text: item.instructions }] } : {}),
            ...(item.route ? { route: { text: item.route } } : {}),
          }],
          dispenseRequest: {
            numberOfRepeatsAllowed: item.refills,
            quantity: { value: item.quantity },
            expectedSupplyDuration: { value: item.durationDays, unit: 'days', system: UCUM, code: 'd' },
          },
        }),
      )
    })
  }

  private noteDocument(note: CareRecord['notes'][number]) {
    const text = [
      note.title,
      ...note.sections.map((s) => `${s.heading}\n${s.body}`),
      ...note.addenda.map((a) => `Addendum (${iso(a.at)})\n${a.text}`),
    ].join('\n\n')
    return this.add({
      resourceType: 'DocumentReference',
      meta: { profile: [`${PROFILE}DocumentReference`] },
      status: 'current',
      docStatus: 'final',
      type: code(SNOMED, '371530004', 'Clinical consultation report'),
      subject: { reference: this.patient() },
      ...(note.signedAt ? { date: iso(note.signedAt) } : {}),
      content: [{ attachment: { contentType: 'text/plain', language: 'en-IN', data: base64(text), title: note.title, ...(note.signedAt ? { creation: iso(note.signedAt) } : {}) } }],
    })
  }

  private diagnosticReport(result: CareRecord['results'][number]) {
    const observation = this.add({
      resourceType: 'Observation',
      status: 'final',
      code: { text: result.title },
      subject: { reference: this.patient() },
      issued: iso(result.reviewedAt),
      valueString: result.summary,
      ...(result.flag ? { interpretation: [code('http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', INTERPRETATION[result.flag].code, INTERPRETATION[result.flag].display)] } : {}),
    })
    return this.add({
      resourceType: 'DiagnosticReport',
      meta: { profile: [`${PROFILE}${result.kind === 'lab' ? 'DiagnosticReportLab' : 'DiagnosticReportImaging'}`] },
      identifier: [{ system: `https://facility.ndhm.gov.in/${this.record.organisation.facilityId}/orders`, value: result.reference }],
      status: 'final',
      category: [{ text: result.category }],
      code: { text: result.title },
      subject: { reference: this.patient() },
      encounter: { reference: this.encounter() },
      issued: iso(result.reviewedAt),
      performer: [{ reference: this.organisation() }],
      resultsInterpreter: [{ reference: this.practitioner(this.record.clinician.id, this.record.clinician.name, null, this.record.clinician.qualification) }],
      result: [{ reference: observation }],
      conclusion: result.summary,
    })
  }

  private vitalObservations() {
    return [...this.vitalObservationsBySection().values()].flat()
  }

  private vitalObservationsBySection() {
    const sections = new Map<string, string[]>()
    const vitals = this.record.vitals
    if (!vitals) return sections
    const push = (section: string, ref: string) => sections.set(section, [...(sections.get(section) ?? []), ref])
    const base = (loinc: string, display: string, vital = true) => ({
      resourceType: 'Observation',
      meta: { profile: [`${PROFILE}${vital ? 'ObservationVitalSigns' : 'Observation'}`] },
      status: 'final',
      ...(vital ? { category: VITAL_CATEGORY } : {}),
      code: code(LOINC, loinc, display),
      subject: { reference: this.patient() },
      effectiveDateTime: iso(vitals.recordedAt),
    })
    if (vitals.systolic !== null && vitals.diastolic !== null) {
      push('Vital Signs', this.add({
        ...base('85354-9', 'Blood pressure panel with all children optional'),
        component: [
          { code: code(LOINC, '8480-6', 'Systolic blood pressure'), valueQuantity: { value: vitals.systolic, unit: 'mmHg', system: UCUM, code: 'mm[Hg]' } },
          { code: code(LOINC, '8462-4', 'Diastolic blood pressure'), valueQuantity: { value: vitals.diastolic, unit: 'mmHg', system: UCUM, code: 'mm[Hg]' } },
        ],
      }))
    }
    for (const sign of VITAL_SIGNS) {
      const value = vitals[sign.field]
      if (value === null) continue
      push(sign.section, this.add({ ...base(sign.code, sign.display, sign.field !== 'bloodSugar'), valueQuantity: { value, unit: sign.unit, system: UCUM, code: sign.ucum } }))
    }
    return sections
  }
}
