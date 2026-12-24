// ABDM's record types (hiTypes), in the words the clinic uses.
export const HI_TYPE_LABEL = {
  OPConsultation: 'Consultation',
  Prescription: 'Prescription',
  DiagnosticReport: 'Lab or imaging report',
  DischargeSummary: 'Discharge summary',
  ImmunizationRecord: 'Immunisation record',
  HealthDocumentRecord: 'Health document',
  WellnessRecord: 'Vitals',
  Invoice: 'Invoice',
}

export const HI_TYPES = Object.keys(HI_TYPE_LABEL)

export const hiTypeLabel = (type) => HI_TYPE_LABEL[type] ?? type
export const hiTypeList = (types) => types.map(hiTypeLabel).join(', ')
