// A received FHIR document (from another facility, through ABDM) as plain lines a clinician can read. Nothing in it is
// rendered as HTML: narrative is reduced to text, because it comes from outside the clinic.

const text = (value) => (typeof value === 'string' ? value.trim() : '')
const concept = (value) => text(value?.text) || text(value?.coding?.find((coding) => text(coding?.display))?.display) || text(value?.coding?.[0]?.code)
const quantity = (value) => (value && value.value !== undefined ? `${value.value}${value.unit ? ` ${value.unit}` : ''}` : '')

// Narrative XHTML to text, without ever parsing it as a document.
export function narrativeText(div) {
  return text(String(div ?? '').replace(/<(br|\/p|\/div|\/li|\/tr)\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n'))
}

function observationValue(resource) {
  if (resource.valueQuantity) return quantity(resource.valueQuantity)
  if (resource.valueString) return text(resource.valueString)
  if (resource.valueCodeableConcept) return concept(resource.valueCodeableConcept)
  if (Array.isArray(resource.component)) {
    return resource.component.map((part) => [concept(part.code), quantity(part.valueQuantity) || text(part.valueString)].filter(Boolean).join(' ')).filter(Boolean).join(', ')
  }
  return ''
}

// One line per clinical resource. Null for the parties (patient, practitioner, organisation, encounter), which the
// header already names.
export function resourceLine(resource) {
  if (!resource || typeof resource !== 'object') return null
  switch (resource.resourceType) {
    case 'Condition':
      return [concept(resource.code), concept(resource.clinicalStatus)].filter(Boolean).join(' · ') || 'Condition'
    case 'AllergyIntolerance':
      return `Allergy: ${concept(resource.code) || 'not named'}`
    case 'MedicationRequest':
    case 'MedicationStatement': {
      const dosage = (resource.dosageInstruction ?? resource.dosage ?? []).map((entry) => text(entry?.text)).filter(Boolean).join('; ')
      return [concept(resource.medicationCodeableConcept) || 'Medication', dosage].filter(Boolean).join(' — ')
    }
    case 'Observation':
      return [concept(resource.code), observationValue(resource)].filter(Boolean).join(': ') || 'Observation'
    case 'DiagnosticReport':
      return [concept(resource.code), text(resource.conclusion)].filter(Boolean).join(' — ') || 'Diagnostic report'
    case 'Procedure':
      return `Procedure: ${concept(resource.code) || 'not named'}`
    case 'Immunization':
      return `Immunisation: ${concept(resource.vaccineCode) || 'not named'}`
    case 'ServiceRequest':
      return `Ordered: ${concept(resource.code) || 'not named'}`
    case 'DocumentReference':
    case 'Binary': {
      const attachment = resource.content?.[0]?.attachment
      return `Attached document${text(attachment?.title) ? `: ${text(attachment.title)}` : ''}${attachment?.contentType ? ` (${attachment.contentType}, not shown here)` : ' (not shown here)'}`
    }
    case 'Patient':
    case 'Practitioner':
    case 'Organization':
    case 'Encounter':
    case 'Composition':
      return null
    default:
      return resource.resourceType ? `${resource.resourceType} entry` : null
  }
}

const name = (resource) => text(resource?.name?.[0]?.text) || [text(resource?.name?.[0]?.prefix?.[0]), ...(resource?.name?.[0]?.given ?? []).map(text), text(resource?.name?.[0]?.family)].filter(Boolean).join(' ') || text(resource?.name)

// { title, date, author, organisation, sections: [{ title, lines }] }. Resources the Composition does not list are
// shown under "Other entries", so nothing received is hidden.
export function readDocument(bundle) {
  const entries = Array.isArray(bundle?.entry) ? bundle.entry : []
  const byUrl = new Map()
  for (const entry of entries) {
    const resource = entry?.resource
    if (!resource) continue
    if (entry.fullUrl) byUrl.set(entry.fullUrl, resource)
    if (resource.resourceType && resource.id) byUrl.set(`${resource.resourceType}/${resource.id}`, resource)
  }
  const composition = entries.map((entry) => entry?.resource).find((resource) => resource?.resourceType === 'Composition')
  const listed = new Set()
  const sections = (composition?.section ?? []).map((section) => {
    const lines = (section.entry ?? []).flatMap((reference) => {
      const resource = byUrl.get(reference?.reference)
      if (resource) listed.add(resource)
      const line = resourceLine(resource)
      return line ? [line] : []
    })
    const narrative = narrativeText(section.text?.div)
    return { title: text(section.title) || concept(section.code) || 'Section', lines: lines.length ? lines : narrative ? narrative.split('\n') : [] }
  })
  const others = entries.map((entry) => entry?.resource).filter((resource) => resource && resource !== composition && !listed.has(resource)).map(resourceLine).filter(Boolean)
  if (others.length) sections.push({ title: 'Other entries', lines: others })
  const author = byUrl.get(composition?.author?.[0]?.reference)
  const organisation = byUrl.get(composition?.custodian?.reference) ?? entries.map((entry) => entry?.resource).find((resource) => resource?.resourceType === 'Organization')
  return { title: text(composition?.title) || 'Health record', date: composition?.date ?? bundle?.timestamp ?? null, author: name(author) || null, organisation: name(organisation) || null, sections }
}
