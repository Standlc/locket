/**
 * The passphrase and setup sheets (docs/electron-app.md §7.3; 0.4 NativeViews.swift), one page loaded at
 * locket://app/sheet.html in a sandboxed view over the main page. It talks only to `window.sheetHost`: what to ask,
 * then one answer or a cancel. The main page never sees this page or its passphrase.
 *
 * Password fields are type=password (Chromium turns on secure keyboard entry while one has focus), with no
 * autocomplete, spellcheck or reveal. Return approves, Escape cancels. The rules and messages are model.ts's.
 * A vault other than the account's default one (`vault` in the ask) is named under the heading of both sheets.
 */
import { StrictMode, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DialogDescription, DialogFooter, DialogForm } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { NativeSelect } from '@/components/ui/native-select'
import { Dialog, DialogScrollArea, useDialogExit } from '@/Parts'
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

const secret = {
  autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false,
  onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  },
} as const

function Vault({ vault }: { vault: string | undefined }): React.JSX.Element | null {
  return vault === undefined ? null : <p className="note warn" data-testid="sheet-vault">{separateVault(vault)}</p>
}

function SheetField({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor: string; children: React.ReactNode }): React.JSX.Element {
  return <Field>
    <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
    {children}
    {hint === undefined ? null : <FieldDescription className="ui-text-[11px]">{hint}</FieldDescription>}
  </Field>
}

function Problem({ text }: { text: string | null }): React.JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { ref.current?.scrollIntoView({ block: 'nearest' }) }, [text])
  return text === null ? null : <FieldError ref={ref} role="alert" data-testid="sheet-problem">{text}</FieldError>
}

interface SheetActions {
  onSubmit(answer: SheetAnswer): void
  onCancel(): void
}

function Buttons({ approve, onCancel }: { approve: string; onCancel(): void }): React.JSX.Element {
  return <DialogFooter>
    <Button type="button" variant="ghost" onClick={onCancel} data-testid="sheet-cancel">Cancel</Button>
    <Button type="submit" data-testid="sheet-approve">{approve}</Button>
  </DialogFooter>
}

function PassphraseSheet({ ask, vault, onSubmit, onCancel }: { ask: PassphraseAsk; vault: string | undefined } & SheetActions): React.JSX.Element {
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
    onSubmit({ kind: 'passphrase', passphrase: r.value.passphrase, grant: r.value.grant })
  }
  return <DialogForm data-sheet="passphrase" onSubmit={submit}>
    <DialogScrollArea>
      <DialogDescription data-testid="sheet-subtitle">{ask.title}</DialogDescription>
      <Vault vault={vault} />
      {ask.lines.map((line, i) => <p key={i} className="ui-text-muted-foreground" data-testid="sheet-line">{line}</p>)}
      <SheetField label="Vault passphrase" htmlFor="passphrase" hint="Touch ID is unavailable. Use your vault passphrase to continue.">
        <Input {...secret} id="passphrase" type="password" placeholder="Vault passphrase" data-autofocus value={passphrase}
          onChange={e => setPassphrase(e.target.value)} data-testid="sheet-passphrase" />
      </SheetField>
      {ask.canGrant ? <>
        <SheetField label={ask.grantLabel} htmlFor="grant">
          <NativeSelect id="grant" value={item} onChange={e => setItem(e.target.value)} data-testid="sheet-grant">
            {durationItems(ask).map(t => <option key={t} value={t}>{t}</option>)}
          </NativeSelect>
        </SheetField>
        {item === CUSTOM ? <div className="ui-flex ui-items-center ui-gap-1.5" data-testid="sheet-custom">
          <Input id="custom-amount" className="ui-w-[60px]" inputMode="numeric" aria-label="Amount" value={amount}
            onChange={e => setAmount(e.target.value)} data-testid="sheet-custom-amount" />
          <NativeSelect aria-label="Unit" value={unit} onChange={e => setUnit(e.target.value === 'hours' ? 'hours' : 'minutes')} data-testid="sheet-custom-unit">
            <option value="minutes">minutes</option>
            <option value="hours">hours</option>
          </NativeSelect>
          <span className="ui-text-muted-foreground">{maxLabel(ask.maxMinutes)}</span>
        </div> : null}
      </> : null}
      <Problem text={problem} />
    </DialogScrollArea>
    <Buttons approve="Approve" onCancel={() => { setPassphrase(''); onCancel() }} />
  </DialogForm>
}

function SetupSheet({ vault, onSubmit, onCancel }: { vault: string | undefined } & SheetActions): React.JSX.Element {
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
    onSubmit({ kind: 'setup', passphrase: r.value })
  }
  return <DialogForm data-sheet="setup" onSubmit={submit}>
    <DialogScrollArea>
      <Vault vault={vault} />
      <SheetField label="Passphrase" htmlFor="first" hint={`Use at least ${MIN_NEW_PASSPHRASE} characters. Keep it somewhere safe.`}>
        <Input {...secret} id="first" type="password" placeholder="New passphrase" data-autofocus value={first}
          onChange={e => setFirst(e.target.value)} data-testid="sheet-new-passphrase" />
      </SheetField>
      <SheetField label="Confirm passphrase" htmlFor="second">
        <Input {...secret} id="second" type="password" placeholder="Repeat the passphrase" value={second}
          onChange={e => setSecond(e.target.value)} data-testid="sheet-repeat-passphrase" />
      </SheetField>
      <p className="ui-text-muted-foreground">Use Touch ID for everyday approvals. Your passphrase is the recovery option when Touch ID is unavailable.</p>
      <Problem text={problem} />
    </DialogScrollArea>
    <Buttons approve="Create vault" onCancel={() => { setFirst(''); setSecond(''); onCancel() }} />
  </DialogForm>
}

function Sheet({ host }: { host: SheetHost }): React.JSX.Element | null {
  const [ask, setAsk] = useState<SheetAsk | null>(null)
  // The host removes this entire view as soon as it receives a reply.
  const answer = useRef<SheetAnswer | null>(null)
  const dialog = useDialogExit(() => {
    setAsk(null)
    if (answer.current === null) host.cancel()
    else host.submit(answer.current)
    answer.current = null
  })
  const actions: SheetActions = {
    onSubmit: value => { answer.current = value; dialog.close() },
    onCancel: dialog.close,
  }
  useEffect(() => {
    host.ask().then(setAsk, () => host.cancel())
  }, [host])
  if (ask === null) return null
  const vault = typeof ask.vault === 'string' && ask.vault !== '' ? ask.vault : undefined
  const setup = ask.kind === 'setup'
  return <Dialog title={setup ? 'Create your vault' : 'Approve with your passphrase'}
    description={setup ? <span data-testid="sheet-subtitle">A private home for your development secrets.</span> : undefined}
    dialog={dialog}>
    {setup ? <SetupSheet vault={vault} {...actions} /> : <PassphraseSheet ask={ask.ask} vault={vault} {...actions} />}
  </Dialog>
}

for (const t of ['contextmenu', 'dragstart', 'dragover', 'drop'] as const) {
  document.addEventListener(t, e => e.preventDefault(), true)
}

const root = document.getElementById('root')
const host = window.sheetHost
if (root !== null && host !== undefined) {
  createRoot(root).render(<StrictMode><Sheet host={host} /></StrictMode>)
}
