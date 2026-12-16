import { useApiResource } from '../../hooks/useApiResource'
import { configApi } from '../configuration/api'
import { useLiveRefresh } from '../workspace/useLiveRefresh'

// The clinic's insurance figures. They reload when a colleague changes insurance records, and with `tick`.
export function useInsuranceOverview(tick = '') {
  const overview = useApiResource(() => configApi.insuranceOverview(), `insurance-overview:${tick}`)
  useLiveRefresh(['insurance'], overview.reload)
  return overview
}
