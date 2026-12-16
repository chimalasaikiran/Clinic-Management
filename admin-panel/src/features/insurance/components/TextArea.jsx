import { useId } from 'react'
import Field from '../../../components/ui/Field'
import { errorIdFor } from '../../../components/ui/fieldStyles'

export default function TextArea({ label, hint, required, error, rows = 3, ...props }) {
  const id = useId()
  return (
    <Field label={label} hint={hint} htmlFor={id} required={required} error={error}>
      <textarea
        id={id}
        rows={rows}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorIdFor(id) : undefined}
        className="rounded-md border border-slate-200 px-3 py-2 text-[13px] outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
        {...props}
      />
    </Field>
  )
}
