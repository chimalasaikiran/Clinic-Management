import { icons } from '../../../assets/icons'
import { cn } from '../../../lib/cn'

export function CheckOption({ checked, onChange, children, className }) {
  return (
    <label className={cn('inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700', className)}>
      <input type="checkbox" checked={checked} onChange={onChange} className="size-4 rounded accent-ink" />
      {children}
    </label>
  )
}

const NOTICE_TONES = {
  neutral: 'border-slate-200/80 bg-slate-50 text-slate-600',
  warning: 'border-amber-200 bg-amber-50 text-amber-800',
  success: 'border-teal-200 bg-teal-50/70 text-teal-800',
}

export function Notice({ tone = 'neutral', icon = icons.infoCircle, title, children }) {
  return (
    <div className={cn('flex items-start gap-3 rounded-xl border px-4 py-3.5', NOTICE_TONES[tone])}>
      <img src={icon} alt="" className="mt-0.5 shrink-0" />
      <div className="text-xs leading-[18px]">
        <p className="text-[13px] font-semibold">{title}</p>
        {children}
      </div>
    </div>
  )
}

export function FieldError({ children }) {
  return children ? (
    <p role="alert" className="text-xs leading-4 text-rose-600">
      {children}
    </p>
  ) : null
}
