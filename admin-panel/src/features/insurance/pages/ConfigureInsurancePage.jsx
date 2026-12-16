import { useNavigate } from 'react-router-dom'
import TextLink from '../../../components/ui/TextLink'
import Panel from '../../../components/workspace/Panel'
import { ROUTES } from '../../../config/routes'
import InsuranceFrame from '../components/InsuranceFrame'
import InsuranceSetupForm from '../components/InsuranceSetupForm'

// The registration questions again, for a clinic that has not set insurance up or had turned it off.
export default function ConfigureInsurancePage() {
  const navigate = useNavigate()
  return (
    <InsuranceFrame crumbs={[{ label: 'Insurance Management', to: ROUTES.insurance }, { label: 'Configure' }]} title="Configure insurance" description="Add the insurers and TPAs your clinic works with, and the agreements that cover your branches.">
      <Panel className="max-w-3xl">
        <InsuranceSetupForm submitLabel="Save insurance setup" onSaved={() => navigate(ROUTES.insurance)} footer={<TextLink to={ROUTES.insurance} className="self-center text-xs font-semibold">Cancel</TextLink>} />
      </Panel>
    </InsuranceFrame>
  )
}
