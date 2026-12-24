import { AppError } from '../../common/errors/app-error'
import { AbdmError } from '../abdm/abdm.logic'

// ABDM's own message is shown as it came, never reworded (M1 screen rule, CRT_ABHA_107, VRFY_ABHA_307, VRFY_ABHA_402).
// What Clinic OS adds is only the status and, for failures of the connection itself, a plain explanation.
export function fromAbdm(error: unknown): unknown {
  if (!(error instanceof AbdmError)) return error
  if (error.code === 'ABDM_NOT_CONFIGURED' || error.code === 'ABHA_NOT_CONFIGURED') return new AppError(503, error.code, error.message)
  if (error.kind === 'rejected') return new AppError(422, error.code, error.message)
  if (error.kind === 'auth') {
    // A refused user token is the person's ABHA sign-in ending, not Clinic OS's credentials.
    if (error.code === 'ABDM-1094' || error.code === 'ABDM-1006') return new AppError(422, 'ABHA_SESSION_EXPIRED', `${error.message} Start the ABHA step again.`)
    return new AppError(502, 'ABDM_CREDENTIALS', 'ABDM refused Clinic OS’s connection. Ask the Clinic OS operator to check the ABDM credentials.')
  }
  if (error.kind === 'unknown') return new AppError(504, 'ABDM_NO_ANSWER', 'ABDM did not answer in time. If an OTP was being sent, it may still arrive.')
  return new AppError(502, 'ABDM_UNAVAILABLE', 'ABDM could not be reached. Try again in a moment.')
}

export async function viaAbdm<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw fromAbdm(error)
  }
}
