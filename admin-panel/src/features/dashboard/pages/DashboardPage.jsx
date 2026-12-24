import { Navigate, useParams } from 'react-router-dom'
import { pathFor, ROUTES } from '../../../config/routes'
import { useAuth } from '../../auth/context/useAuth'
import { dashboardKind } from '../day/dayView'
import DoctorDashboard from '../day/DoctorDashboard'
import NurseDashboard from '../day/NurseDashboard'
import ReceptionDashboard from '../day/ReceptionDashboard'
import { roleAddress } from '../roleAddress'
import OverviewDashboard from './OverviewDashboard'

const DASHBOARDS = { overview: OverviewDashboard, doctor: DoctorDashboard, nurse: NurseDashboard, reception: ReceptionDashboard }

function useOwnDashboardPath() {
  const { organisation } = useAuth()
  return pathFor(ROUTES.roleDashboard, { role: roleAddress(organisation?.roles) })
}

// /dashboard has no page of its own: it opens the dashboard address of the signed-in person's role.
export function DashboardRedirect() {
  return <Navigate to={useOwnDashboardPath()} replace />
}

export default function DashboardPage() {
  const { can } = useAuth()
  const { role } = useParams()
  const own = useOwnDashboardPath()
  // Another role's address opens your own dashboard, so a shared link never shows a different view.
  if (pathFor(ROUTES.roleDashboard, { role }) !== own) return <Navigate to={own} replace />
  const Dashboard = DASHBOARDS[dashboardKind(can)]
  return <Dashboard />
}
