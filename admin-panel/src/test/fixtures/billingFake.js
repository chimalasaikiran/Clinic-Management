// The API fakes the current test talks to (see test/setup.js): `use` swaps the billing fake, `useInventory` the
// inventory and pharmacy one, `usePayroll` the payroll one, for tests that need different records. Each fake's `calls` and `state` show what
// the screens sent.
export const billingFake = {
  current: null,
  inventory: null,
  payroll: null,
  reports: null,
  dashboard: null,
  workspace: null,
  leads: null,
  messaging: null,
  campaigns: null,
  content: null,
  config: null,
  insurance: null,
  onlinePayments: null,
  abha: null,
  use(fake) {
    this.current = fake
    return fake
  },
  useInventory(fake) {
    this.inventory = fake
    return fake
  },
  usePayroll(fake) {
    this.payroll = fake
    return fake
  },
  useReports(fake) {
    this.reports = fake
    return fake
  },
  useDashboard(fake) {
    this.dashboard = fake
    return fake
  },
  useWorkspace(fake) {
    this.workspace = fake
    return fake
  },
  useLeads(fake) {
    this.leads = fake
    return fake
  },
  useMessaging(fake) {
    this.messaging = fake
    return fake
  },
  useCampaigns(fake) {
    this.campaigns = fake
    return fake
  },
  useContent(fake) {
    this.content = fake
    return fake
  },
  useOnlinePayments(fake) {
    this.onlinePayments = fake
    return fake
  },
  useAbha(fake) {
    this.abha = fake
    return fake
  },
  useConfig(fake) {
    this.config = fake
    return fake
  },
  useInsurance(fake) {
    this.insurance = fake
    return fake
  },
}
