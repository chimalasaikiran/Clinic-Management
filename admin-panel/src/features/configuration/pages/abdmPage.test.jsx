import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ROUTES } from '../../../config/routes'
import { authState } from '../../../test/auth'
import { createAbhaApi } from '../../../test/fixtures/abhaApi'
import { billingFake } from '../../../test/fixtures/billingFake'
import { renderRoute } from '../../../test/renderRoute'

const fake = vi.hoisted(() => ({ api: null }))
// Drawing a QR code needs a canvas, which the test browser lacks; the address it encodes is what matters.
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async (text) => `data:image/png;base64,${btoa(text)}`) } }))
vi.mock('../abdmApi', () => ({ abdmApi: new Proxy({}, { get: (_, method) => (...args) => fake.api[method](...args) }) }))

const MILESTONES = [
  { id: 'foundation', title: 'ABDM connection, callbacks and transaction log', status: 'built', note: 'Built. Not yet run against the ABDM sandbox: sandbox credentials are needed.' },
  { id: 'M1', title: 'ABHA creation, verification and Scan & Share', status: 'not_built', note: 'Planned (phase B).' },
]

const branch = (overrides) => ({ id: 'b-main', code: 'MAIN', name: 'Main Clinic', city: 'Hyderabad', status: 'active', facility: null, ...overrides })
const counts = { queued: 0, awaitingCallback: 0, completed: 0, failed: 1, unknown: 0, timedOut: 0, callbacksUnhandled: 1, callbacksFailed: 0 }

function createAbdmApi({ configured = false } = {}) {
  const state = {
    status: {
      platform: { configured, environment: 'sandbox', gatewayUrl: 'https://dev.abdm.gov.in', bridgeUrl: 'https://api.clinic.test/abdm', encryptionReady: true, workerEnabled: true, retentionDays: 7, productionApproved: false },
      milestones: MILESTONES,
      counts,
      branches: [branch()],
    },
    saved: [],
    retried: [],
  }
  const copy = () => JSON.parse(JSON.stringify(state.status))
  return {
    state,
    status: async () => copy(),
    saveFacility: async (branchId, body) => {
      state.saved.push([branchId, body])
      state.status.branches[0].facility = { ...body, abdmName: null, linkedAsHip: false, linkedAsHiu: false, abdmActive: null, lastCheckedAt: null, lastError: null }
      return copy()
    },
    removeFacility: async () => {
      state.status.branches[0].facility = null
      return copy()
    },
    check: async () => ({
      checkedAt: '2026-12-18T06:00:00.000Z',
      gateway: { ok: false, errorCode: 'ABDM_NOT_CONFIGURED', error: 'ABDM is not connected on this server: ABDM_CLIENT_ID and ABDM_CLIENT_SECRET are not set.' },
      bridge: { registered: false, urlMatches: false, active: null, blocklisted: null },
      status: copy(),
    }),
    transactions: async () => ({
      items: [{ id: 't-1', requestId: '0f3c2b1a-1111-4222-8333-444455556666', operation: 'bridge.services', method: 'GET', path: '/api/hiecm/gateway/v3/bridge-services', facilityId: null, status: 'failed', attempts: 5, nextAttemptAt: null, httpStatus: 503, errorCode: 'ABDM-1001', errorMessage: 'Service unavailable', createdAt: '2026-12-18T05:00:00.000Z', retryable: true }],
      page: 1,
      pageSize: 25,
      total: 1,
    }),
    retry: async (id) => {
      state.retried.push(id)
      return { id, requestId: 'new', status: 'queued' }
    },
    callbacks: async () => ({
      items: [{ id: 'c-1', requestId: 'abc', path: 'api/v3/hip/patient/share', facilityId: 'IN3610000001', status: 'unhandled', headerNames: [], errorCode: null, errorMessage: null, receivedAt: '2026-12-18T05:30:00.000Z', processedAt: null, transaction: null, bodyKept: true }],
      page: 1,
      pageSize: 25,
      total: 1,
    }),
    callbackBody: async (id) => ({ id, path: 'api/v3/hip/patient/share', body: { intent: 'sandbox-test' } }),
  }
}

beforeEach(() => {
  fake.api = createAbdmApi()
})

describe('ABDM & NHCX page', () => {
  it('says plainly when ABDM is not connected and what is not built yet', async () => {
    renderRoute(ROUTES.abdm)

    expect(await screen.findByText('ABDM is not connected on this server')).toBeInTheDocument()
    expect(screen.getByText('Not granted')).toBeInTheDocument()
    expect(screen.getByText('Built, not sandbox-tested')).toBeInTheDocument()
    expect(screen.getByText('Not built')).toBeInTheDocument()
    expect(screen.queryByText(/sandbox verified$/i)).not.toBeInTheDocument()
  })

  it('records a branch’s HFR facility ID and refuses a facility with no role', async () => {
    const user = userEvent.setup({ delay: null })
    renderRoute(ROUTES.abdm)

    await user.click(await screen.findByRole('button', { name: 'Set up' }))
    const drawer = screen.getByRole('dialog')
    await user.type(within(drawer).getByLabelText(/HFR facility ID/), 'IN3610000001')
    await user.click(within(drawer).getByLabelText('Shares records (HIP)'))
    await user.click(within(drawer).getByRole('button', { name: 'Save' }))
    expect(within(drawer).getByRole('alert')).toHaveTextContent('Choose whether this branch shares records')
    expect(fake.api.state.saved).toHaveLength(0)

    await user.click(within(drawer).getByLabelText('Requests records (HIU)'))
    await user.click(within(drawer).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(fake.api.state.saved).toEqual([['b-main', { facilityId: 'IN3610000001', hipEnabled: false, hiuEnabled: true, linkOtpTemplateRef: null }]])
    const facilities = screen.getAllByRole('table')[0]
    expect(within(facilities).getByText('IN3610000001')).toBeInTheDocument()
    expect(within(facilities).getByText('Not checked yet')).toBeInTheDocument()
  })

  it('takes the MSG91 template for linking codes only for a branch that shares records, and says when there is none', async () => {
    const user = userEvent.setup({ delay: null })
    renderRoute(ROUTES.abdm)

    await user.click(await screen.findByRole('button', { name: 'Set up' }))
    let drawer = screen.getByRole('dialog')
    await user.type(within(drawer).getByLabelText(/HFR facility ID/), 'IN3610000001')
    await user.click(within(drawer).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(fake.api.state.saved[0][1].linkOtpTemplateRef).toBeNull()
    expect(within(screen.getAllByRole('table')[0]).getByText(/patient-started linking is off/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    drawer = screen.getByRole('dialog')
    await user.type(within(drawer).getByLabelText('MSG91 template for linking codes'), '  6650aa11b2c3d4e5f6a7b8c9 ')
    await user.click(within(drawer).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(fake.api.state.saved[1][1]).toEqual({ facilityId: 'IN3610000001', hipEnabled: true, hiuEnabled: false, linkOtpTemplateRef: '6650aa11b2c3d4e5f6a7b8c9' })
    expect(screen.queryByText(/patient-started linking is off/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    drawer = screen.getByRole('dialog')
    await user.click(within(drawer).getByLabelText('Shares records (HIP)'))
    expect(within(drawer).queryByLabelText('MSG91 template for linking codes')).not.toBeInTheDocument()
  })

  it('shows the reason a connection check failed', async () => {
    const user = userEvent.setup({ delay: null })
    renderRoute(ROUTES.abdm)

    await user.click(await screen.findByRole('button', { name: 'Check connection' }))
    expect(await screen.findByText('ABDM did not accept the connection')).toBeInTheDocument()
    expect(screen.getByText(/ABDM_CLIENT_ID and ABDM_CLIENT_SECRET are not set/)).toBeInTheDocument()
  })

  it('lists calls and messages for the integration manager, sends a failed call again and opens a message', async () => {
    const user = userEvent.setup({ delay: null })
    renderRoute(ROUTES.abdm)

    expect(await screen.findByText('bridge.services')).toBeInTheDocument()
    expect(screen.getByText('ABDM-1001: Service unavailable')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Send again' }))
    await waitFor(() => expect(fake.api.state.retried).toEqual(['t-1']))

    await user.click(await screen.findByRole('button', { name: 'View contents' }))
    const modal = await screen.findByRole('dialog')
    expect(within(modal).getByText(/recorded in the audit log/)).toBeInTheDocument()
    expect(within(modal).getByText(/sandbox-test/)).toBeInTheDocument()
  })

  it('hides the exchange log without abdm.manage, and facility editing without organisation settings', async () => {
    renderRoute(ROUTES.abdm, undefined, { auth: authState({ permissions: ['settings.organisation'] }) })
    expect(await screen.findByRole('button', { name: 'Set up' })).toBeInTheDocument()
    expect(screen.queryByText('Calls to ABDM')).not.toBeInTheDocument()
  })

  it('adds a Scan & Share counter at a HIP branch and shows its QR code', async () => {
    fake.api.state.status.branches[0].facility = { facilityId: 'IN3610000001', hipEnabled: true, hiuEnabled: false, abdmName: null, linkedAsHip: null, linkedAsHiu: null, abdmActive: null, lastCheckedAt: null, lastError: null }
    const abha = billingFake.useAbha(createAbhaApi())
    const user = userEvent.setup({ delay: null })
    renderRoute(ROUTES.abdm)

    await user.click(await screen.findByRole('button', { name: 'Add counter' }))
    const drawer = screen.getByRole('dialog')
    await user.type(within(drawer).getByLabelText(/Counter id/), 'OPD-1')
    await user.type(within(drawer).getByLabelText(/^Name/), 'OPD registration')
    await user.click(within(drawer).getByRole('button', { name: 'Save' }))
    expect(within(drawer).getByRole('alert')).toHaveTextContent('1 to 20 letters and digits')
    await user.clear(within(drawer).getByLabelText(/Counter id/))
    await user.type(within(drawer).getByLabelText(/Counter id/), 'OPD1')
    await user.click(within(drawer).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(abha.state.calls).toContainEqual(['addCounter', { branchId: 'b-main', counterId: 'OPD1', name: 'OPD registration' }])
    await user.click(await screen.findByRole('button', { name: 'Show QR code' }))
    const modal = await screen.findByRole('dialog')
    expect(within(modal).getByText('https://phrsbx.abdm.gov.in/share-profile?hip-id=IN3610000001&counter-id=OPD1')).toBeInTheDocument()
    expect(await within(modal).findByRole('img', { name: 'QR code for counter OPD1' })).toBeInTheDocument()
  })

  it('offers no counters until a branch shares records as a HIP', async () => {
    renderRoute(ROUTES.abdm)
    expect(await screen.findByText(/to add counters there/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add counter' })).not.toBeInTheDocument()
  })

  it('opens for an integration manager who cannot edit organisation settings', async () => {
    renderRoute(ROUTES.abdm, undefined, { auth: authState({ permissions: ['abdm.manage'] }) })
    expect(await screen.findByText('Calls to ABDM')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set up' })).not.toBeInTheDocument()
  })
})
