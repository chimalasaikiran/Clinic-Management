import { useNavigate } from 'react-router-dom'
import { icons } from '../../../assets/icons'
import PageHeading from '../../../components/ui/PageHeading'
import TextLink from '../../../components/ui/TextLink'
import { ROUTES } from '../../../config/routes'
import InsuranceSetupForm from '../../insurance/components/InsuranceSetupForm'
import OnboardingLayout from '../components/OnboardingLayout'
import { ONBOARDING_STEPS } from '../data/onboardingSteps'

export default function RegistrationInsurancePage() {
  const navigate = useNavigate()
  return (
    <OnboardingLayout step={ONBOARDING_STEPS.insurance} formSide="left">
      <PageHeading title="Set up insurance for your clinic" description="Tell us which insurers and TPAs you work with. If your clinic does not take insurance, choose No and carry on." />
      <InsuranceSetupForm
        submitLabel="Continue to Review"
        onSaved={() => navigate(ROUTES.registrationReview)}
        footer={
          <div className="flex justify-center">
            <TextLink to={ROUTES.specialties} className="py-1 text-xs leading-4 font-semibold">
              <img src={icons.arrowLeft} alt="" />
              Back to clinical specialties
            </TextLink>
          </div>
        }
      />
    </OnboardingLayout>
  )
}
