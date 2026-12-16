import { useState } from 'react'
import { FileText, Upload } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { FilterField } from '../../../components/workspace/RecordKit'
import { cn } from '../../../lib/cn'
import { DOCUMENT_ACCEPT, documentFileError, fileSize, stamp } from '../claimLogic'

// The files on a policy or claim, with an upload row when `onUpload` is given. `kinds` are the [id, label]
// choices offered for a new file; `labels` names every kind.
export default function DocumentList({ documents, labels, kinds, urlOf, onUpload, onRemove, empty = 'No documents uploaded yet.' }) {
  const [kind, setKind] = useState('')
  const [pending, setPending] = useState(false)
  const [removing, setRemoving] = useState(null)
  const [error, setError] = useState('')

  const run = async (work) => {
    setPending(true)
    setError('')
    try {
      await work()
      setRemoving(null)
    } catch (failed) {
      setError(failed.message)
    } finally {
      setPending(false)
    }
  }
  const choose = (event) => {
    const file = event.target.files?.[0]
    // Lets the same file be chosen again after an error.
    event.target.value = ''
    if (!file) return
    const problem = kind ? documentFileError(file) : 'Choose the document type first.'
    if (problem) setError(problem)
    else {
      run(async () => {
        await onUpload(kind, file)
        // The next file is usually of another type.
        setKind('')
      })
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {documents.length === 0 ? <p className="text-xs text-on-surface-variant">{empty}</p> : (
        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
          {documents.map((document) => (
            <li key={document.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5 text-xs">
              <FileText className="size-4 shrink-0 text-outline" aria-hidden="true" />
              <div className="min-w-0 flex-1 basis-40">
                <p className="font-semibold">{labels[document.kind] ?? document.kind}</p>
                <p className="truncate text-outline">{document.fileName} · {fileSize(document.size)} · {document.createdBy}, {stamp(document.createdAt)}</p>
              </div>
              {removing === document.id ? (
                <span className="flex items-center gap-2">
                  Remove this document?
                  <ActionButton size="sm" variant="danger" disabled={pending} onClick={() => run(() => onRemove(document.id))}>Remove</ActionButton>
                  <ActionButton size="sm" onClick={() => setRemoving(null)}>Keep</ActionButton>
                </span>
              ) : (
                <span className="flex items-center gap-3 font-semibold text-brand">
                  <a href={urlOf(document.id)} target="_blank" rel="noreferrer" aria-label={`View ${document.fileName}`} className="hover:underline">View</a>
                  <a href={urlOf(document.id, true)} aria-label={`Download ${document.fileName}`} className="hover:underline">Download</a>
                  {onRemove && <button type="button" aria-label={`Remove ${document.fileName}`} onClick={() => setRemoving(document.id)} className="text-danger hover:underline">Remove</button>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {onUpload && (
        <div className="flex flex-wrap items-end gap-3">
          <FilterField label="Document type" value={kind} onChange={setKind} options={[['', 'Choose the type'], ...kinds]} className="min-w-44 flex-1" />
          <label className={cn('inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-300 bg-white px-3.5 py-2.5 text-[13px] font-medium focus-within:ring-2 focus-within:ring-brand/30 hover:bg-slate-50', pending && 'pointer-events-none opacity-50')}>
            <Upload className="size-3.5" aria-hidden="true" />
            {pending ? 'Uploading…' : 'Upload document'}
            <input type="file" accept={DOCUMENT_ACCEPT} disabled={pending} onChange={choose} className="sr-only" />
          </label>
        </div>
      )}
      {onUpload && <p className="text-[11px] text-outline">PDF up to 10 MB, or JPG, PNG or WebP up to 5 MB.</p>}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  )
}
