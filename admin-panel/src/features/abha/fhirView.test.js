import { describe, expect, it } from 'vitest'
import { narrativeText, readDocument, resourceLine } from './fhirView'

// A trimmed NRCeS OPConsultRecord, as another facility might send it. Test values only.
const BUNDLE = {
  resourceType: 'Bundle',
  type: 'document',
  timestamp: '2025-03-14T05:00:00Z',
  entry: [
    {
      fullUrl: 'urn:uuid:c1',
      resource: {
        resourceType: 'Composition',
        title: 'Consultation Report',
        date: '2025-03-14T04:30:00Z',
        author: [{ reference: 'urn:uuid:pr1' }],
        custodian: { reference: 'urn:uuid:org1' },
        section: [
          { title: 'Chief complaints', entry: [{ reference: 'urn:uuid:cond1' }] },
          { title: 'Medications', entry: [{ reference: 'urn:uuid:med1' }] },
          { title: 'Plan', text: { div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Review in <b>2 weeks</b></p><script>alert(1)</script></div>' } },
        ],
      },
    },
    { fullUrl: 'urn:uuid:pr1', resource: { resourceType: 'Practitioner', name: [{ text: 'Dr. Test Clinician' }] } },
    { fullUrl: 'urn:uuid:org1', resource: { resourceType: 'Organization', name: 'Sandbox City Hospital' } },
    { fullUrl: 'urn:uuid:cond1', resource: { resourceType: 'Condition', code: { coding: [{ display: 'Low back pain' }] }, clinicalStatus: { coding: [{ code: 'active' }] } } },
    { fullUrl: 'urn:uuid:med1', resource: { resourceType: 'MedicationRequest', medicationCodeableConcept: { text: 'Paracetamol 500 mg' }, dosageInstruction: [{ text: 'One tablet twice a day' }] } },
    { fullUrl: 'urn:uuid:obs1', resource: { resourceType: 'Observation', code: { text: 'Blood pressure' }, component: [{ code: { text: 'Systolic' }, valueQuantity: { value: 122, unit: 'mmHg' } }, { code: { text: 'Diastolic' }, valueQuantity: { value: 78, unit: 'mmHg' } }] } },
  ],
}

describe('reading a received document', () => {
  it('lists each section’s entries as lines, and keeps what the sections do not list', () => {
    expect(readDocument(BUNDLE)).toEqual({
      title: 'Consultation Report',
      date: '2025-03-14T04:30:00Z',
      author: 'Dr. Test Clinician',
      organisation: 'Sandbox City Hospital',
      sections: [
        { title: 'Chief complaints', lines: ['Low back pain · active'] },
        { title: 'Medications', lines: ['Paracetamol 500 mg — One tablet twice a day'] },
        { title: 'Plan', lines: ['Review in 2 weeks', 'alert(1)'] },
        { title: 'Other entries', lines: ['Blood pressure: Systolic 122 mmHg, Diastolic 78 mmHg'] },
      ],
    })
  })

  it('never keeps markup from the narrative', () => {
    expect(narrativeText('<div><p>A &amp; B</p><img src=x onerror="steal()"><br/>C</div>')).toBe('A & B\nC')
  })

  it('says what an attachment is without showing it', () => {
    expect(resourceLine({ resourceType: 'DocumentReference', content: [{ attachment: { title: 'Discharge summary', contentType: 'application/pdf', data: 'JVBERi0x' } }] })).toBe('Attached document: Discharge summary (application/pdf, not shown here)')
    expect(resourceLine({ resourceType: 'Patient' })).toBeNull()
  })

  it('copes with a bundle that is not a well-formed document', () => {
    expect(readDocument({ resourceType: 'Bundle' })).toEqual({ title: 'Health record', date: null, author: null, organisation: null, sections: [] })
  })
})
