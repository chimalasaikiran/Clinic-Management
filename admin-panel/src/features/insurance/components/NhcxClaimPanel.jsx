import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { CheckRow, InfoNote } from '../../../components/workspace/controls'
import Modal from '../../../components/workspace/Modal'
import Panel from '../../../components/workspace/Panel'
import StatusPill from '../../../components/workspace/StatusPill'
import { useApiResource } from '../../../hooks/useApiResource'
import { CLAIM_DOCUMENTS, fileSize, rupees } from '../claimLogic'
import { ACTION, labelOf, MESSAGE, NOTICE, PAYMENT_STAGE, QUESTION, STEP, when } from '../nhcxLabels'
import { nhcxApi } from '../nhcxApi'
import TextArea from './TextArea'

const WITH_INSURER = ['sent', 'acknowledged', 'query']
const MAX_BYTES = 10 * 1024 * 1024

// The claim's life on NHCX: pre-authorisation and claim steps, the insurer's questions and payment notices, and
// the messages exchanged. The claim's status follows the insurer's answers; staff only record the settlement.
// `onChanged` reloads the claim after anything here changes it.
export default function NhcxClaimPanel({ claim, processes, onChanged }) {
  const resource = useApiResource(() => nhcxApi.claim(claim.id), `nhcx-claim:${claim.id}:${claim.version}`)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const [answering, setAnswering] = useState(null)
  const view = resource.data
  if (!view) return resource.error ? <Panel title="NHCX"><InfoNote tone="danger">{resource.error.message}</InfoNote></Panel> : null
  const used = view.nhcxPreauth || view.nhcxClaim || view.messages.length > 0
  if (!view.recipientCode && !used) return null

  const run = async (work) => {
    setPending(true)
    setFailure('')
    try {
      await work()
      refresh()
    } catch (failed) {
      setFailure(failed.message)
    } finally {
      setPending(false)
    }
  }
  const refresh = () => {
    resource.reload()
    onChanged()
  }
  const cashlessDraft = claim.method === 'cashless' && claim.status === 'draft'
  const claimActive = view.nhcxClaim && view.nhcxClaim !== 'failed'
  const canPreauth = processes && cashlessDraft && view.recipientCode && !claimActive && !WITH_INSURER.includes(view.nhcxPreauth) && view.nhcxPreauth !== 'approved'
  const canSend = processes && cashlessDraft && view.recipientCode && !claimActive && !WITH_INSURER.includes(view.nhcxPreauth)

  return (
    <Panel
      title="NHCX"
      subtitle={view.recipientCode ? `Sent to ${view.recipientCode} through the National Health Claims Exchange` : 'Neither the insurer nor the TPA is on NHCX now.'}
      action={<ActionButton size="sm" icon={RefreshCw} onClick={refresh}>Refresh</ActionButton>}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Step title="Pre-authorisation" status={view.nhcxPreauth} empty={claim.method === 'cashless' ? 'Not asked for' : 'Not used for reimbursement claims'}>
          {view.nhcxPreauth === 'approved' && <p>{rupees(view.nhcxPreauthAmount)}{view.nhcxPreauthRef ? ` · reference ${view.nhcxPreauthRef}` : ''}</p>}
          {view.nhcxPreauthNote && <p>{view.nhcxPreauthNote}</p>}
        </Step>
        <Step title="Claim" status={view.nhcxClaim} empty={claim.method === 'cashless' ? 'Not sent through NHCX' : 'Reimbursement claims are made by the patient'}>
          {view.nhcxClaimNote && <p>{view.nhcxClaimNote}</p>}
        </Step>
      </div>
      {failure && <InfoNote tone="danger" className="mt-4"><span role="alert">{failure}</span></InfoNote>}
      {(canPreauth || canSend) && (
        <div className="mt-4 flex flex-wrap gap-2">
          {canPreauth && <ActionButton size="sm" disabled={pending} onClick={() => run(() => nhcxApi.sendPreauth(claim.id))}>{view.nhcxPreauth ? 'Ask for pre-authorisation again' : 'Ask for pre-authorisation'}</ActionButton>}
          {canSend && <ActionButton size="sm" variant="primary" disabled={pending} onClick={() => run(() => nhcxApi.sendClaim(claim.id))}>{view.nhcxClaim === 'failed' ? 'Send the claim again' : 'Send the claim through NHCX'}</ActionButton>}
        </div>
      )}
      {claimActive && <p className="mt-3 text-[11px] text-outline">The claim’s status now changes only when the insurer answers. Record the settlement when the payment arrives, unless a payment notice records it.</p>}

      <Questions questions={view.questions} processes={processes} onAnswer={setAnswering} />
      <Notices notices={view.paymentNotices} />
      <Messages messages={view.messages} />

      {answering && <AnswerDialog question={answering} documents={claim.documents} onClose={() => setAnswering(null)} onSent={() => { setAnswering(null); refresh() }} />}
    </Panel>
  )
}

function Step({ title, status, empty, children }) {
  const [label, tone] = status ? labelOf(STEP, status) : [empty, 'neutral']
  return (
    <div className="rounded-md border border-slate-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-semibold">{title}</p>
        <StatusPill tone={tone} dot>{label}</StatusPill>
      </div>
      <div className="mt-2 flex flex-col gap-1 text-xs text-on-surface-variant empty:hidden">{children}</div>
    </div>
  )
}

function Section({ title, children }) {
  return (
    <section className="mt-6">
      <h3 className="mb-2 text-[13px] font-semibold">{title}</h3>
      {children}
    </section>
  )
}

function Questions({ questions, processes, onAnswer }) {
  if (!questions.length) return null
  return (
    <Section title="Questions from the insurer">
      <ul className="flex flex-col gap-3">
        {questions.map((question) => {
          const [label, tone] = labelOf(QUESTION, question.status)
          return (
            <li key={question.id} className="rounded-md border border-slate-200 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-outline">{when(question.createdAt)}</p>
                <StatusPill tone={tone} dot>{label}</StatusPill>
              </div>
              <p className="mt-1 text-[13px] whitespace-pre-line">{question.question}</p>
              {question.reply && <p className="mt-2 border-l-2 border-slate-200 pl-3 whitespace-pre-line text-on-surface-variant">{question.reply}{question.replyDocumentIds.length ? ` · ${question.replyDocumentIds.length} document${question.replyDocumentIds.length === 1 ? '' : 's'}` : ''}{question.repliedAt ? ` · ${when(question.repliedAt)}` : ''}</p>}
              {question.errorMessage && <p className="mt-1 text-danger">{question.errorMessage}</p>}
              {processes && question.status !== 'sent' && <div className="mt-2"><ActionButton size="sm" onClick={() => onAnswer(question)}>{question.status === 'failed' ? 'Answer again' : 'Answer'}</ActionButton></div>}
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

function Notices({ notices }) {
  if (!notices.length) return null
  return (
    <Section title="Payment notices">
      <ul className="flex flex-col gap-3">
        {notices.map((notice) => {
          const [label, tone] = labelOf(NOTICE, notice.outcome)
          return (
            <li key={notice.id} className="rounded-md border border-slate-200 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold">{PAYMENT_STAGE[notice.stage] ?? 'Payment notice'} · {rupees(notice.paymentAmount)}</p>
                <StatusPill tone={tone} dot>{label}</StatusPill>
              </div>
              <p className="mt-1 text-on-surface-variant">{[notice.utr && `UTR ${notice.utr}`, notice.paymentDate && `paid ${notice.paymentDate}`, `received ${when(notice.createdAt)}`].filter(Boolean).join(' · ')}</p>
              {notice.deductions.length > 0 && <p className="mt-1 text-on-surface-variant">Deductions: {notice.deductions.map((item) => `${item.type} ${rupees(item.amount)}`).join(', ')}</p>}
              {notice.note && <p className="mt-1 text-on-surface-variant">{notice.note}</p>}
            </li>
          )
        })}
      </ul>
      <p className="mt-2 text-[11px] text-outline">A payment notice never adds a payment to the invoice. Record the amount received in Billing.</p>
    </Section>
  )
}

function Messages({ messages }) {
  if (!messages.length) return null
  return (
    <Section title="Messages">
      <ol className="flex flex-col gap-2 text-xs">
        {messages.map((message) => (
          <li key={message.id} className="flex flex-wrap items-start justify-between gap-2 border-l-2 border-slate-200 pl-3">
            <div className="min-w-0">
              <p className="font-semibold">{message.direction === 'incoming' ? '← ' : '→ '}{ACTION[message.action] ?? message.action}</p>
              <p className="text-outline">{when(message.createdAt)}{message.errorMessage ? ` · ${message.errorCode ? `${message.errorCode}: ` : ''}${message.errorMessage}` : ''}</p>
            </div>
            <StatusPill tone={labelOf(MESSAGE, message.status)[1]}>{labelOf(MESSAGE, message.status)[0]}</StatusPill>
          </li>
        ))}
      </ol>
    </Section>
  )
}

function AnswerDialog({ question, documents, onClose, onSent }) {
  const [reply, setReply] = useState(question.reply ?? '')
  const [chosen, setChosen] = useState(question.replyDocumentIds ?? [])
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const size = documents.filter((document) => chosen.includes(document.id)).reduce((sum, document) => sum + (document.size ?? 0), 0)
  const toggle = (id) => setChosen((current) => (current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]))

  const send = async (event) => {
    event.preventDefault()
    if (!reply.trim()) return setFailure('Write the answer to the insurer.')
    if (size > MAX_BYTES) return setFailure('The chosen documents add up to more than 10 MB. Send fewer at a time.')
    setPending(true)
    setFailure('')
    try {
      await nhcxApi.reply(question.id, { reply: reply.trim(), documentIds: chosen })
      onSent()
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }

  return (
    <Modal open onClose={onClose} eyebrow="Question from the insurer" title="Answer through NHCX" description={question.question}>
      <form onSubmit={send} noValidate>
        <div className="flex flex-col gap-4 px-6 py-5">
          <TextArea label="Answer" required rows={4} maxLength={2000} value={reply} onChange={(event) => setReply(event.target.value)} />
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-xs font-medium text-on-surface">Documents to send</legend>
            {documents.length ? documents.map((document) => (
              <CheckRow key={document.id} checked={chosen.includes(document.id)} onChange={() => toggle(document.id)} label={document.fileName}>
                <p className="text-[13px] font-semibold">{document.fileName}</p>
                <p className="text-xs text-on-surface-variant">{CLAIM_DOCUMENTS[document.kind] ?? document.kind}{document.size ? ` · ${fileSize(document.size)}` : ''}</p>
              </CheckRow>
            )) : <p className="text-xs text-on-surface-variant">This claim has no documents. Upload them under Claim documents first to send any.</p>}
          </fieldset>
          {failure && <InfoNote tone="danger"><span role="alert">{failure}</span></InfoNote>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-6 py-4">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton type="submit" variant="primary" disabled={pending}>{pending ? 'Sending…' : 'Send answer'}</ActionButton>
        </div>
      </form>
    </Modal>
  )
}
