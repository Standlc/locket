import { useEffect, useId, useRef, useState } from 'react'
import type { ImportEntry } from '../../protocol.js'
import { MAX_VALUE_BYTES, NAME_RE, RESERVED_NAME_PREFIX } from '../../types.js'
import { MAX_IMPORT_ENTRIES, MAX_IMPORT_NAME_CHARS, MAX_IMPORT_VALUE_BYTES } from '../../import-file.js'
import type { Actions } from './App.js'
import type { PaneProject } from './ProjectPane.js'
import { Dialog, Tip, plainInput } from './Parts.js'
import { PasswordInput } from './PasswordInput.js'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Eye, EyeOff, Trash2 } from 'lucide-react'

interface DraftEntry extends ImportEntry { id: number }

function nameProblem(name: string, duplicate: boolean): string | null {
  if (!name) return 'Enter a name'
  if (name.length > MAX_IMPORT_NAME_CHARS) return `Use at most ${MAX_IMPORT_NAME_CHARS} characters`
  if (!NAME_RE.test(name)) return 'Letters, digits and _, not starting with a digit'
  if (name.startsWith(RESERVED_NAME_PREFIX)) return `Names starting with ${RESERVED_NAME_PREFIX} are reserved`
  return duplicate ? 'This name appears more than once in the import' : null
}

/** Multiline .env drafts must keep their line breaks when revealed or edited. */
function ImportValue(props: { id: string; value: string; disabled: boolean; invalid: boolean; describedBy?: string; onChange: (value: string) => void }): React.JSX.Element {
  const [shown, setShown] = useState(false)
  const [multiline, setMultiline] = useState(() => /[\r\n]/.test(props.value))
  const textarea = useRef<HTMLTextAreaElement>(null)
  const pasteCursor = useRef<number | null>(null)
  useEffect(() => {
    if (multiline && pasteCursor.current !== null && textarea.current) {
      textarea.current.focus()
      textarea.current.setSelectionRange(pasteCursor.current, pasteCursor.current)
      pasteCursor.current = null
    }
  }, [multiline])
  useEffect(() => {
    const hide = (): void => setShown(false)
    const visibility = (): void => { if (document.visibilityState === 'hidden') hide() }
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', visibility)
    return () => { window.removeEventListener('blur', hide); document.removeEventListener('visibilitychange', visibility) }
  }, [])
  const common = { id: props.id, value: props.value, disabled: props.disabled, 'aria-label': 'Value',
    'aria-invalid': props.invalid, 'aria-describedby': props.describedBy }
  if (!multiline) return <PasswordInput {...common} placeholder="Secret value" onChange={event => props.onChange(event.target.value)}
    onPaste={event => {
      const pasted = event.clipboardData.getData('text/plain')
      if (!/[\r\n]/.test(pasted)) return
      event.preventDefault()
      const start = event.currentTarget.selectionStart ?? props.value.length
      const end = event.currentTarget.selectionEnd ?? props.value.length
      pasteCursor.current = start + pasted.replace(/\r\n?/g, '\n').length
      setMultiline(true)
      props.onChange(props.value.slice(0, start) + pasted + props.value.slice(end))
    }} />
  const label = shown ? 'Hide value' : 'Show value'
  return <div className="password-input import-multiline">
    <Textarea ref={textarea} {...plainInput} {...common} autoComplete="off" rows={2}
      className={shown ? 'import-value-textarea' : 'import-value-textarea import-value-masked'}
      onChange={event => props.onChange(event.target.value)} />
    <Tip content={label}><Button type="button" variant="ghost" size="icon" className="password-toggle hover:ui-bg-transparent"
      disabled={props.disabled} aria-label={label} aria-pressed={shown}
      onMouseDown={event => event.preventDefault()} onClick={() => setShown(current => !current)}>
      {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
    </Button></Tip>
  </div>
}

export function ImportSecrets({ project, file, initialEnv, busy, actions, onClose }: {
  project: PaneProject & { id: string }
  file: { name: string; entries: ImportEntry[] }
  initialEnv: string
  busy: boolean
  actions: Actions
  onClose: () => void
}): React.JSX.Element {
  const [env, setEnv] = useState(initialEnv)
  const [rows, setRows] = useState<DraftEntry[]>(() => file.entries.map((entry, id) => ({ ...entry, id })))
  const prefix = useId()
  const cancel = useRef<HTMLButtonElement>(null)
  const removeButtons = useRef(new Map<number, HTMLButtonElement>())
  const hasEnvironment = project.environments.some(environment => environment.name === env)
  const existingNames = new Set(project.entries.filter(entry => hasEnvironment && entry.env === env).map(entry => entry.name))
  const overwriteCount = rows.filter(row => existingNames.has(row.name)).length
  const emptyCount = rows.filter(row => row.value === '').length
  const warningSummary = [
    overwriteCount > 0 ? `${overwriteCount} already ${overwriteCount === 1 ? 'exists' : 'exist'}` : null,
    emptyCount > 0 ? `${emptyCount} empty` : null,
  ].filter(Boolean).join(', ')
  const names = new Map<string, number>()
  for (const row of rows) names.set(row.name, (names.get(row.name) ?? 0) + 1)
  const encoder = new TextEncoder()
  const sizes = rows.map(row => encoder.encode(row.value).byteLength)
  const totalSize = sizes.reduce((sum, size) => sum + size, 0)
  const formProblem = totalSize > MAX_IMPORT_VALUE_BYTES ? 'The selected values exceed the 1 MiB import limit.'
    : rows.length > MAX_IMPORT_ENTRIES ? `Import at most ${MAX_IMPORT_ENTRIES} secrets at a time.` : null
  const problems = rows.map((row, index) => ({
    name: nameProblem(row.name, (names.get(row.name) ?? 0) > 1),
    value: row.value.includes('\0') ? 'The value cannot contain a NUL character.'
      : (sizes[index] ?? 0) > MAX_VALUE_BYTES ? 'The value is larger than 1 MiB.' : null,
  }))
  const canImport = rows.length > 0 && hasEnvironment && formProblem === null && problems.every(problem => problem.name === null && problem.value === null)
  const update = (id: number, patch: Partial<ImportEntry>): void => setRows(current => current.map(row => row.id === id ? { ...row, ...patch } : row))
  const remove = (id: number): void => {
    const index = rows.findIndex(row => row.id === id)
    const next = rows[index + 1] ?? rows[index - 1]
    setRows(current => current.filter(row => row.id !== id))
    requestAnimationFrame(() => (next ? removeButtons.current.get(next.id) : cancel.current)?.focus())
  }
  const save = async (): Promise<void> => {
    if (busy || !canImport) return
    if (await actions.importValues(project.id, env, rows.map(({ name, value }) => ({ name, value })))) onClose()
  }
  return <Dialog title="Import secrets" description={file.name} wide showClose={false} onClose={() => { if (!busy) onClose() }}
    headerAside={warningSummary ? <Badge variant="secondary" className="ui-rounded-full ui-bg-[var(--warn-bg)] ui-text-[var(--warn)]" role="status">
      {warningSummary}
    </Badge> : undefined}>
    <form className="form import-form" data-testid="import-form" aria-busy={busy} onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="field">
        <label className="muted" htmlFor={`${prefix}-env`}>Environment</label>
        <Select value={hasEnvironment ? env : ''} onValueChange={setEnv} disabled={busy}>
          <SelectTrigger id={`${prefix}-env`} aria-label="Environment" aria-invalid={!hasEnvironment} aria-describedby={!hasEnvironment ? `${prefix}-env-error` : undefined} data-testid="import-environment">
            <SelectValue placeholder="Environment" />
          </SelectTrigger>
          <SelectContent><SelectGroup><SelectLabel>Environment</SelectLabel>
            {project.environments.map(environment => <SelectItem key={environment.name} value={environment.name}>{environment.name}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        {!hasEnvironment && <div className="field-error" id={`${prefix}-env-error`}>Choose an environment</div>}
      </div>
      <fieldset className="field">
        <legend className="muted">Secrets</legend>
        <div className="import-scroll">
          <div className="import-rows" role="list" aria-label="Secrets to import">
            {rows.length === 0 && <p className="muted import-empty">No secrets selected</p>}
            {rows.map((row, index) => {
              const problem = problems[index]!
              const overwrite = existingNames.has(row.name)
              const warning = overwrite
                ? 'Conflict. The secret will be overwritten'
                : row.value === '' ? 'Empty secret' : null
              const rowId = `${prefix}-${row.id}`
              return <div key={row.id} className="import-item" role="listitem" data-import-row={row.id}>
                <div className={`import-row-fields${warning !== null ? ' import-item-warning' : ''}`}>
                  {warning !== null && <p className="import-row-warning" id={`${rowId}-warning`}>{warning}</p>}
                  <div className="field">
                    <Input aria-label="Name" placeholder="YOUR_VARIABLE" value={row.name} disabled={busy} {...plainInput}
                      onChange={event => update(row.id, { name: event.target.value })} aria-invalid={problem.name !== null}
                      aria-describedby={problem.name !== null ? `${rowId}-name-error` : warning !== null ? `${rowId}-warning` : undefined} />
                    {problem.name !== null && <div className="field-error" id={`${rowId}-name-error`}>{problem.name}</div>}
                  </div>
                  <div className="field">
                    <ImportValue id={`${rowId}-value`} value={row.value} disabled={busy} invalid={problem.value !== null}
                      describedBy={problem.value !== null ? `${rowId}-value-error` : warning !== null ? `${rowId}-warning` : undefined}
                      onChange={value => update(row.id, { value })} />
                    {problem.value !== null && <div className="field-error" id={`${rowId}-value-error`}>{problem.value}</div>}
                  </div>
                </div>
                <Tip content="Remove from import"><Button type="button" variant="ghost-muted" size="icon" disabled={busy}
                  ref={element => { if (element) removeButtons.current.set(row.id, element); else removeButtons.current.delete(row.id) }}
                  aria-label={`Remove ${row.name || `secret ${index + 1}`} from import`} onClick={() => remove(row.id)}><Trash2 aria-hidden="true" /></Button></Tip>
              </div>
            })}
          </div>
        </div>
      </fieldset>
      {formProblem !== null && <div className="field-error" role="alert">{formProblem}</div>}
      <div className="modal-actions">
        <Button ref={cancel} type="button" variant="ghost-muted" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || !canImport}>Import {rows.length} {rows.length === 1 ? 'secret' : 'secrets'}</Button>
      </div>
    </form>
  </Dialog>
}
