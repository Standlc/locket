/**
 * The passphrase and setup sheets (docs/electron-app.md §7.3; 0.4 NativeViews.swift), one page loaded at
 * locket://app/sheet.html in a modal child window. It talks only to `window.sheetHost` (preload/sheet.ts): what to ask,
 * then one answer or a cancel. The main page never sees this page or its passphrase.
 *
 * Password fields are type=password (Chromium turns on secure keyboard entry while one has focus), with no
 * autocomplete, spellcheck or reveal. Return approves, Escape cancels. The rules and messages are model.ts's.
 * A vault other than the account's default one (`vault` in the ask) is named under the heading of both sheets.
 */
import { StrictMode, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { PassphraseAsk, SheetAnswer, SheetAsk } from '../contracts.js'
import { separateVault } from '../contracts.js'
import { attemptsText, CUSTOM, durationItems, maxLabel, MIN_NEW_PASSPHRASE, ONCE, passphraseAnswer, setupAnswer } from './model.js'
import type { CustomUnit } from './model.js'

interface SheetHost {
  ask(): Promise<SheetAsk>
  submit(answer: SheetAnswer): void
  cancel(): void
}

declare global {
  interface Window {
    sheetHost?: SheetHost
  }
}

const secret = { autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false } as const

function Heading({ title, subtitle }: { title: string; subtitle: string }): React.JSX.Element {
  return <div className="ui-flex ui-flex-col ui-gap-1">
    <h1 className="sheet-title ui-m-0 ui-text-[15px] ui-font-semibold ui-leading-5">{title}</h1>
    <p className="muted ui-m-0" data-testid="sheet-subtitle">{subtitle}</p>
  </div>
}

function Vault({ vault }: { vault: string | undefined }): React.JSX.Element | null {
  return vault === undefined ? null : <p className="note warn ui-m-0" data-testid="sheet-vault">{separateVault(vault)}</p>
}

function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor: string; children: React.ReactNode }): React.JSX.Element {
  return <div className="field">
    <label htmlFor={htmlFor}>{label}</label>
    {children}
    {hint === undefined ? null : <span className="field-hint ui-text-[11px]">{hint}</span>}
  </div>
}

function Problem({ text }: { text: string | null }): React.JSX.Element | null {
  return text === null ? null : <p className="field-error ui-m-0" role="alert" data-testid="sheet-problem">{text}</p>
}

function Buttons({ approve, onCancel }: { approve: string; onCancel(): void }): React.JSX.Element {
  return <>
    <hr className="ui-m-0 ui-border-0 ui-border-t ui-border-solid ui-border-border" />
    <div className="ui-flex ui-justify-end ui-gap-2">
      <Button type="button" variant="ghost-muted" onClick={onCancel} data-testid="sheet-cancel">Cancel</Button>
      <Button type="submit" data-testid="sheet-approve">{approve}</Button>
    </div>
  </>
}

function PassphraseSheet({ ask, vault, host }: { ask: PassphraseAsk; vault: string | undefined; host: SheetHost }): React.JSX.Element {
  const [passphrase, setPassphrase] = useState('')
  const [item, setItem] = useState(ONCE)
  const [amount, setAmount] = useState('30')
  const [unit, setUnit] = useState<CustomUnit>('minutes')
  const [problem, setProblem] = useState<string | null>(ask.wrong ? attemptsText(ask.attemptsLeft) : null)
  const submit = (e: FormEvent): void => {
    e.preventDefault()
    const r = passphraseAnswer(ask, { passphrase, item, amount, unit })
    if (!r.ok) { setProblem(r.problem); return }
    setPassphrase('')
    host.submit({ kind: 'passphrase', passphrase: r.value.passphrase, grant: r.value.grant })
  }
  return <form className="sheet ui-flex ui-flex-col ui-gap-3.5 ui-p-5" data-sheet="passphrase" onSubmit={submit}>
    <Heading title="Approve with your passphrase" subtitle={ask.title} />
    <Vault vault={vault} />
    {ask.lines.map((line, i) => <p key={i} className="muted ui-m-0" data-testid="sheet-line">{line}</p>)}
    <Field label="Vault passphrase" htmlFor="passphrase" hint="Touch ID is unavailable. Use your vault passphrase to continue.">
      <Input {...secret} id="passphrase" type="password" placeholder="Vault passphrase" autoFocus value={passphrase}
        onChange={e => setPassphrase(e.target.value)} data-testid="sheet-passphrase" />
    </Field>
    {ask.canGrant ? <>
      <Field label={ask.grantLabel} htmlFor="grant">
        <select id="grant" value={item} onChange={e => setItem(e.target.value)} data-testid="sheet-grant">
          {durationItems(ask).map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </Field>
      {item === CUSTOM ? <div className="ui-flex ui-items-center ui-gap-1.5" data-testid="sheet-custom">
        <Input id="custom-amount" className="ui-w-[60px]" inputMode="numeric" aria-label="Amount" value={amount}
          onChange={e => setAmount(e.target.value)} data-testid="sheet-custom-amount" />
        <select aria-label="Unit" value={unit} onChange={e => setUnit(e.target.value === 'hours' ? 'hours' : 'minutes')} data-testid="sheet-custom-unit">
          <option value="minutes">minutes</option>
          <option value="hours">hours</option>
        </select>
        <span className="muted">{maxLabel(ask.maxMinutes)}</span>
      </div> : null}
    </> : null}
    <Problem text={problem} />
    <Buttons approve="Approve" onCancel={() => { setPassphrase(''); host.cancel() }} />
  </form>
}

function SetupSheet({ vault, host }: { vault: string | undefined; host: SheetHost }): React.JSX.Element {
  const [first, setFirst] = useState('')
  const [second, setSecond] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const submit = (e: FormEvent): void => {
    e.preventDefault()
    const r = setupAnswer(first, second)
    if (!r.ok) {
      setProblem(r.problem)
      if (r.clearSecond === true) setSecond('')
      return
    }
    setFirst('')
    setSecond('')
    host.submit({ kind: 'setup', passphrase: r.value })
  }
  return <form className="sheet ui-flex ui-flex-col ui-gap-3.5 ui-p-5" data-sheet="setup" onSubmit={submit}>
    <Heading title="Create your vault" subtitle="A private home for your development secrets." />
    <Vault vault={vault} />
    <Field label="Passphrase" htmlFor="first" hint={`Use at least ${MIN_NEW_PASSPHRASE} characters. Keep it somewhere safe.`}>
      <Input {...secret} id="first" type="password" placeholder="New passphrase" autoFocus value={first}
        onChange={e => setFirst(e.target.value)} data-testid="sheet-new-passphrase" />
    </Field>
    <Field label="Confirm passphrase" htmlFor="second">
      <Input {...secret} id="second" type="password" placeholder="Repeat the passphrase" value={second}
        onChange={e => setSecond(e.target.value)} data-testid="sheet-repeat-passphrase" />
    </Field>
    <p className="muted ui-m-0">Use Touch ID for everyday approvals. Your passphrase is the recovery option when Touch ID is unavailable.</p>
    <Problem text={problem} />
    <Buttons approve="Create vault" onCancel={() => { setFirst(''); setSecond(''); host.cancel() }} />
  </form>
}

function Sheet({ host }: { host: SheetHost }): React.JSX.Element | null {
  const [ask, setAsk] = useState<SheetAsk | null>(null)
  const cancelled = useRef(false)
  useEffect(() => {
    host.ask().then(setAsk, () => host.cancel())
    const escape = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || cancelled.current) return
      e.preventDefault()
      cancelled.current = true
      host.cancel()
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [host])
  if (ask === null) return null
  const vault = typeof ask.vault === 'string' && ask.vault !== '' ? ask.vault : undefined
  return ask.kind === 'passphrase' ? <PassphraseSheet ask={ask.ask} vault={vault} host={host} /> : <SetupSheet vault={vault} host={host} />
}

for (const t of ['contextmenu', 'dragstart', 'dragover', 'drop'] as const) {
  document.addEventListener(t, e => e.preventDefault(), true)
}

const root = document.getElementById('root')
const host = window.sheetHost
if (root !== null && host !== undefined) {
  createRoot(root).render(<StrictMode><Sheet host={host} /></StrictMode>)
}
