import { useEffect, useState } from 'react'
import { cn } from '../../../lib/cn'
import { authApi } from '../api'

// Test accounts the backend offers when it runs as a demo (DEMO_ACCOUNTS=true). Choosing one fills the
// sign-in form; signing in still goes through the normal login. Shows nothing when demo accounts are off.
export default function DemoAccounts({ selectedEmail, onPick }) {
  const [accounts, setAccounts] = useState([])

  useEffect(() => {
    let active = true
    authApi
      .demoAccounts()
      .then((data) => active && setAccounts(Array.isArray(data) ? data : []))
      .catch(() => active && setAccounts([]))
    return () => {
      active = false
    }
  }, [])

  if (!accounts.length) return null

  return (
    <section aria-labelledby="demo-accounts-title" className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4">
      <div>
        <h2 id="demo-accounts-title" className="text-[14px] font-semibold text-slate-900">
          Demo accounts
        </h2>
        <p className="mt-1 text-[12.5px] leading-5 text-slate-500">
          Test accounts in a separate demo clinic. Choose a role to fill in the form, then sign in.
        </p>
      </div>
      <ul className="grid gap-2 sm:grid-cols-2">
        {accounts.map((account) => (
          <li key={account.email}>
            <button
              type="button"
              onClick={() => onPick({ email: account.email, password: account.password })}
              aria-pressed={selectedEmail === account.email}
              title={account.summary}
              className={cn(
                'flex w-full flex-col rounded-xl border px-3 py-2 text-left transition-colors',
                selectedEmail === account.email ? 'border-teal-500 bg-teal-50' : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50',
              )}
            >
              <span className="text-[13px] font-semibold text-slate-800">{account.role}</span>
              <span className="truncate text-[12px] text-slate-500">{account.email}</span>
              <span className="font-mono text-[12px] text-slate-700">{account.password}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
