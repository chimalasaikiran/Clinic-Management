import { isBlank } from '../../lib/validators'
import { MAX_AGREEMENT_SIZE } from './data/options'

// Why a typed-in insurer or TPA cannot be added, or ''.
export function validateUnlistedPartner(name, existingNames) {
  if (isBlank(name)) return 'Enter the name.'
  return existingNames.some((existing) => existing.toLowerCase() === name.trim().toLowerCase()) ? 'This one is already in the list.' : ''
}

// One agreement in the workspace: the checks of the registration step, for an agreement edited on its own.
export function validateAgreement({ insurerId, reference, startDate, endDate, branchIds, methods, services, file }) {
  const errors = {}
  if (isBlank(insurerId)) errors.insurerId = 'Choose the insurance company.'
  if (isBlank(reference) || reference.trim().length < 3) errors.reference = 'Enter the agreement reference.'
  if (isBlank(startDate)) errors.startDate = 'Pick the start date.'
  if (isBlank(endDate)) errors.endDate = 'Pick the expiry date.'
  else if (startDate && endDate <= startDate) errors.endDate = 'The expiry date must be after the start date.'
  if (!methods.length) errors.methods = 'Choose cashless, reimbursement or both.'
  if (!branchIds.length) errors.branches = 'Choose at least one branch.'
  if (!services.length) errors.services = 'Choose at least one service.'
  const fileProblem = agreementFileError(file)
  if (fileProblem) errors.file = fileProblem
  return errors
}

// Returns an error message for an unacceptable agreement file, or '' when it is fine.
export function agreementFileError(file) {
  if (!file) return ''
  if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) return 'Upload the agreement as a PDF.'
  if (file.size > MAX_AGREEMENT_SIZE) return 'The file is larger than 10 MB.'
  return ''
}
