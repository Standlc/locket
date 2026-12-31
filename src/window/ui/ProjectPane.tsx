/**
 * The main area for one project, existing or draft: header (name, repository scope and settings), the
 * environment tabs, the entries and `+ Add secret`. Adding an environment saves it immediately. A CLI-suggested
 * project can be created explicitly, with its first environment, or with its first secret. Its scope came with the
 * suggestion (any process of this user can send one over window.sock), so a draft shows it before anything is saved:
 * the saved project's badge beside the name, the whole scope in the empty environment's text, and again in the
 * Add-secret and new-environment forms that create the project. App.tsx remounts the pane when the scope changes,
 * and holds every selection from the host while one of those forms is open (onDraftForm).
 */
import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { EntrySummary, ImportEntry, ProjectSummary } from '../../protocol.js'
import type { Environment, ScopeRule } from '../../types.js'
import { ENV_NAME_RE, NAME_RE, PROJECT_NAME_RE, RESERVED_ENV_NAMES, RESERVED_NAME_PREFIX } from '../../types.js'
import type { Actions } from './App.js'
import { Confirm, Dialog, DialogScrollArea, Menu, Tip, plainInput, useDialogExit } from './Parts.js'
import { EditEntry } from './EntryDialogs.js'
import { ProjectSettings } from './ProjectSettings.js'
import { PasswordInput, secretValueProblem } from './PasswordInput.js'
import { CopyButton } from './CopyButton.js'
import { EntryValue } from './EntryValue.js'
import { ImportSecrets } from './ImportSecrets.js'
import { scopeSummary } from './format.js'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DialogFooter, DialogForm } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { MoreHorizontal, Plus, Settings2, Upload } from 'lucide-react'

export interface PaneProject {
  key: string
  id: string | null
  name: string
  scopes: ScopeRule[]
  environments: Environment[]
  default_env: string | null
  entries: EntrySummary[]
}

export function entryNameProblem(name: string): string | null {
  if (name.length === 0) return 'Enter a name'
  if (!NAME_RE.test(name)) return 'Letters, digits and _, not starting with a digit'
  if (name.startsWith(RESERVED_NAME_PREFIX)) return `Names starting with ${RESERVED_NAME_PREFIX} are reserved`
  return null
}

export function envNameProblem(name: string, taken: readonly string[]): string | null {
  if (name.length === 0) return 'Enter a name'
  if (!ENV_NAME_RE.test(name)) return 'Lowercase letters, digits, - and _ (up to 32)'
  if (RESERVED_ENV_NAMES.includes(name)) return `“${name}” is reserved`
  if (taken.includes(name)) return `${name} already exists`
  return null
}

export function projectNameProblem(name: string, projects: readonly { name: string }[]): string | null {
  if (name.length === 0) return 'Enter a name'
  if (!PROJECT_NAME_RE.test(name)) return 'Letters, digits, . _ - and / between parts'
  if (projects.some(p => p.name.toLowerCase() === name.toLowerCase())) return `A project named ${name} already exists`
  return null
}

/** In a draft's forms: saving creates the project, for this scope (format.ts scopeSummary, shown whole). */
export function DraftTarget({ id, name, scope, what }: { id?: string; name: string; scope: string; what: 'secret' | 'environment' }): React.JSX.Element {
  return <FieldDescription id={id} data-testid="draft-target">Creates the project {name} for <code className="ui-break-all">{scope}</code> with this {what}.</FieldDescription>
}

/** The project's repository scope (format.ts scopeSummary), truncated, whole on hover or keyboard focus. */
function ScopeBadge({ scope }: { scope: string }): React.JSX.Element {
  return <Tip content={<span className="ui-break-all">{scope}</span>}>
    <Badge variant="secondary" className="project-scope-badge ui-rounded-full" tabIndex={0} aria-label={`Project scope: ${scope}`} data-testid="project-scope">
      <span>{scope}</span>
    </Badge>
  </Tip>
}

export function ProjectPane(props: {
  project: PaneProject
  projects: ProjectSummary[]
  tab: string | null
  busy: boolean
  actions: Actions
  onTab: (env: string) => void
  onRenameDraft: (name: string) => void
  onDiscardDraft: () => void
  onCreated: (id: string, env?: string) => void
  /** Called with true when a draft's Add-secret or new-environment form opens, and with false when it closes or the
   *  pane unmounts. */
  onDraftForm: (open: boolean) => void
}): React.JSX.Element {
  const { project, busy, actions } = props
  const isDraftProject = project.id === null
  const scope = scopeSummary(project.scopes)
  const envNames = project.environments.map(e => e.name)
  const defaultEnv = project.default_env !== null && envNames.includes(project.default_env)
    ? project.default_env : envNames.length === 1 ? envNames[0] : null
  const allTabs = envNames
  const current = props.tab !== null && allTabs.includes(props.tab)
    ? props.tab
    : (defaultEnv ?? allTabs[0] ?? 'prod')
  const [addingEnv, setAddingEnv] = useState(false)
  const [envDraft, setEnvDraft] = useState('')
  const [adding, setAdding] = useState(false)
  const [settings, setSettings] = useState(false)
  // Moving or deleting a secret removes its row before the dialog has finished closing.
  const [entryDialog, setEntryDialog] = useState<{ kind: 'edit' | 'delete'; entry: EntrySummary } | null>(null)
  const [importing, setImporting] = useState<{ name: string; entries: ImportEntry[]; env: string } | null>(null)
  const envDialog = useDialogExit(() => { setAddingEnv(false); setEnvDraft('') })
  const secretDialog = useDialogExit(() => setAdding(false))
  const tabId = useId()
  const pendingEnvFocus = useRef<string | null>(null)
  const addEnvButton = useRef<HTMLButtonElement>(null)
  const nameProblem = isDraftProject ? projectNameProblem(project.name, props.projects) : null
  const envProblem = envDraft.length > 0 ? envNameProblem(envDraft.trim(), allTabs) : null
  const draftForm = isDraftProject && (adding || addingEnv)
  const { onDraftForm } = props
  // A layout effect: App knows of the form in the commit that shows it, before any later event delivers a selection.
  useLayoutEffect(() => {
    if (!draftForm) return
    onDraftForm(true)
    return () => onDraftForm(false)
  }, [draftForm, onDraftForm])

  const inTab = project.entries.filter(e => e.env === current)
  const selectedEntry = entryDialog && inTab.find(e => e.id === entryDialog.entry.id)
  const entry = selectedEntry ?? entryDialog?.entry

  const startImport = async (event: React.MouseEvent<HTMLButtonElement>): Promise<void> => {
    event.currentTarget.focus()
    if (busy || project.id === null) return
    const file = await actions.chooseImportFile(project.id)
    if (file !== null) setImporting({ ...file, env: current })
  }

  const addEnv = async (): Promise<void> => {
    const name = envDraft.trim()
    if (busy || nameProblem !== null || envNameProblem(name, allTabs) !== null) return
    const response = await actions.request({ type: 'env_add', name,
      ...(project.id === null ? { create: { project: { name: project.name, scopes: project.scopes } } } : { project: { id: project.id } }),
    })
    if (response?.type !== 'project') return
    pendingEnvFocus.current = name
    envDialog.close()
    props.onCreated(response.project.id, name)
  }

  return (
    <section className="pane project-pane" data-testid="project-pane" data-project={project.name} data-draft={isDraftProject || undefined}>
      <header className="pane-head">
        {isDraftProject && <div className="eyebrow">New project</div>}
        {isDraftProject ? (
          <div className="draft-head">
            <div className="project-title">
              <Input className={`title-input${nameProblem ? ' invalid' : ''}`} aria-label="Project name" value={project.name}
                aria-invalid={nameProblem !== null} aria-describedby={nameProblem !== null ? `${tabId}-project-error` : undefined}
                onChange={e => props.onRenameDraft(e.target.value.trim())} {...plainInput} data-testid="draft-name" />
              <ScopeBadge scope={scope} />
            </div>
            {nameProblem !== null && <FieldError id={`${tabId}-project-error`}>{nameProblem}</FieldError>}
          </div>
        ) : (
          <div className="title-row">
            <div className="project-title">
              <h1 data-testid="project-name">{project.name}</h1>
              <ScopeBadge scope={scope} />
              <Tip content="Project settings">
                <Button type="button" variant="ghost" size="icon" className="ui-shrink-0 ui-text-muted-foreground" onClick={event => { event.currentTarget.focus(); setSettings(true) }} disabled={busy} aria-label="Project settings" aria-haspopup="dialog"
                  data-testid="project-settings"><Settings2 aria-hidden="true" /></Button>
              </Tip>
            </div>
            <div className="project-toolbar">
              <Button type="button" variant="secondary" disabled={busy} aria-haspopup="dialog" data-testid="import-secrets"
                onClick={startImport}><Upload aria-hidden="true" />Import</Button>
              <Button type="button" disabled={busy} onClick={event => { event.currentTarget.focus(); setAdding(true) }} aria-haspopup="dialog" data-testid="add-secret"><Plus aria-hidden="true" />Add secret</Button>
            </div>
          </div>
        )}
      </header>

      <div className="environment-bar">
      <div className="tabs" role="tablist" aria-label="Environments">
        {allTabs.map(env => (
          <button key={env} type="button" className="nav-item" role="tab" aria-selected={env === current} aria-label={env}
            aria-describedby={env === defaultEnv ? `${tabId}-${env}-default` : undefined}
            id={`${tabId}-${env}`} aria-controls={`${tabId}-panel`} tabIndex={env === current ? 0 : -1}
            onClick={() => props.onTab(env)} data-env={env}
            onKeyDown={e => {
              const index = allTabs.indexOf(env)
              const next = e.key === 'ArrowRight' ? (index + 1) % allTabs.length
                : e.key === 'ArrowLeft' ? (index + allTabs.length - 1) % allTabs.length
                : e.key === 'Home' ? 0 : e.key === 'End' ? allTabs.length - 1 : -1
              if (next < 0) return
              e.preventDefault()
              const target = allTabs[next]
              if (target) props.onTab(target)
              e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
            }}>
            {env}
            {env === defaultEnv && <span id={`${tabId}-${env}-default`} className="tab-default">(default)</span>}
          </button>
        ))}
      </div>
        <Button ref={addEnvButton} type="button" variant="ghost" className="tab-plus" aria-label="Add an environment" aria-haspopup="dialog" disabled={busy || nameProblem !== null}
          onClick={event => { event.currentTarget.focus(); pendingEnvFocus.current = null; setEnvDraft(''); setAddingEnv(true) }} data-testid="add-env"><Plus aria-hidden="true" /><span>Environment</span></Button>
      </div>

      {addingEnv && (
        <Dialog title="Add an environment"
          dialog={envDialog} busy={busy}
          onCloseFocusTarget={() => {
            const name = pendingEnvFocus.current
            pendingEnvFocus.current = null
            // Creating a CLI-suggested project remounts this pane; resolve its newly mounted tab at close time.
            return (name === null ? null : Array.from(document.querySelectorAll<HTMLElement>('[role="tab"][data-env]'))
              .find(tab => tab.dataset.env === name)) ?? addEnvButton.current
          }}>
          <DialogForm aria-busy={busy} onSubmit={event => { event.preventDefault(); void addEnv() }}>
            <DialogScrollArea>
              <Field>
                <FieldLabel htmlFor={`${tabId}-new-env`}>New environment</FieldLabel>
                <Input id={`${tabId}-new-env`} aria-label="New environment" placeholder="development" value={envDraft} disabled={busy}
                  aria-invalid={envProblem !== null} aria-describedby={[isDraftProject ? `${tabId}-env-hint` : '', envProblem !== null ? `${tabId}-env-error` : ''].filter(Boolean).join(' ') || undefined}
                  onChange={event => setEnvDraft(event.target.value)} {...plainInput} data-testid="new-env-input" />
              </Field>
              {envProblem !== null && <FieldError id={`${tabId}-env-error`}>{envProblem}</FieldError>}
              {isDraftProject && <DraftTarget id={`${tabId}-env-hint`} name={project.name} scope={scope} what="environment" />}
            </DialogScrollArea>
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={envDialog.close}>Cancel</Button>
              <Button type="submit" disabled={busy || nameProblem !== null || envNameProblem(envDraft.trim(), allTabs) !== null}>Add</Button>
            </DialogFooter>
          </DialogForm>
        </Dialog>
      )}

      <div className="tab-body" role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${current}`} tabIndex={0}>
        {inTab.length > 0 ? (
          <div className="secrets-table">
          <ul className="entries" data-testid="entries">
            {inTab.map(e => (
              <EntryRow key={e.id} entry={e} project={project} busy={busy} actions={actions}
                onDialog={kind => setEntryDialog({ kind, entry: e })} />
            ))}
          </ul>
          </div>
        ) : (
          <div className="empty-tab" data-testid="empty-tab">
            <h2>Empty environment</h2>
            {isDraftProject && <p data-testid="draft-scope">This project for <code>{scope}</code> hasn’t been saved yet. Add a secret to create it.</p>}
            <div className="row-actions">
              {!isDraftProject && <Button type="button" variant="outline" disabled={busy} aria-haspopup="dialog"
                onClick={startImport}><Upload aria-hidden="true" />Import</Button>}
              <Button type="button" variant="secondary" disabled={busy || nameProblem !== null}
                aria-haspopup="dialog" data-testid={isDraftProject ? 'add-secret' : undefined}
                onClick={event => { event.currentTarget.focus(); setAdding(true) }}><Plus aria-hidden="true" />Add secret</Button>
            </div>
            {isDraftProject && <div className="row-actions empty-secondary-actions">
              <Button type="button" variant="ghost" disabled={busy || nameProblem !== null} data-testid="create-empty-project"
                onClick={async () => {
                  const res = await actions.request({ type: 'project_add', name: project.name, scopes: project.scopes })
                  if (res?.type === 'project') props.onCreated(res.project.id)
                }}>Create project</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={props.onDiscardDraft}>Discard</Button>
            </div>}
          </div>
        )}
        {adding && (
          <Dialog title="Add a secret" showClose={false} dialog={secretDialog} busy={busy}>
          <AddSecret
            initialEnv={current} environments={envNames} entries={project.entries} busy={busy} blocked={nameProblem}
            draft={isDraftProject ? { name: project.name, scope } : null}
            onCancel={secretDialog.close}
            onSave={async (env, name, value) => {
              const ok = await actions.saveValue({ projectId: project.id, env, name, value })
              if (ok) secretDialog.close()
            }}
          />
          </Dialog>
        )}
      </div>

      {entry && entryDialog?.kind === 'edit' && (
        <EditEntry entry={entry} project={project} busy={busy} actions={actions} available={!!selectedEntry}
          onClose={() => setEntryDialog(null)} />
      )}
      {entry && entryDialog?.kind === 'delete' && (
        <Confirm available={!!selectedEntry} title={`Delete ${entry.name}?`} action="Delete" danger
          body={<p>This removes {entry.name} from {project.name} [{entry.env}]. Other environments keep their own {entry.name}.</p>}
          onClose={() => setEntryDialog(null)}
          onConfirm={async () => {
            const id = project.id
            if (id === null) return false
            const response = await actions.request({ type: 'remove', project: { id }, env: entry.env, name: entry.name })
            return response !== null
          }} />
      )}
      {settings && project.id !== null && (
        <ProjectSettings project={project as PaneProject & { id: string }} projects={props.projects} busy={busy} actions={actions}
          onClose={() => setSettings(false)} />
      )}
      {importing !== null && project.id !== null && (
        <ImportSecrets project={project as PaneProject & { id: string }} file={importing} initialEnv={importing.env}
          busy={busy} actions={actions} onClose={() => setImporting(null)} />
      )}
    </section>
  )
}

export function AddSecret(props: {
  initialEnv: string
  environments: string[]
  entries: EntrySummary[]
  busy: boolean
  /** The draft project's name problem: nothing can be saved until it is fixed. */
  blocked: string | null
  /** For a draft: the project that saving creates, and its scope (format.ts scopeSummary). */
  draft: { name: string; scope: string } | null
  onCancel: () => void
  onSave: (env: string, name: string, value: string) => Promise<void>
}): React.JSX.Element {
  const [env, setEnv] = useState(props.initialEnv)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const valueProblem = secretValueProblem(value)
  const valueId = useId()
  const errorId = useId()
  const envErrorId = useId()
  const envId = useId()
  const targetId = useId()
  const hasEnvironment = props.environments.includes(env)
  const problem = entryNameProblem(name) ?? (props.entries.some(e => e.env === env && e.name === name) ? `${name} already exists in ${env}; use Edit to change it` : null)
  const save = (): void => {
    if (!props.busy && hasEnvironment && problem === null && props.blocked === null && valueProblem === null) void props.onSave(env, name, value)
  }
  return (
    <DialogForm data-testid="add-form" onSubmit={e => { e.preventDefault(); save() }}>
      <DialogScrollArea>
        {props.draft !== null && <DraftTarget id={targetId} name={props.draft.name} scope={props.draft.scope} what="secret" />}
        <Field>
          <FieldLabel htmlFor={envId}>Environment</FieldLabel>
          <Select value={hasEnvironment ? env : ''} onValueChange={setEnv} disabled={props.busy}>
            <SelectTrigger id={envId} aria-label="Environment" data-testid="add-environment" aria-invalid={!hasEnvironment}
              aria-describedby={!hasEnvironment ? envErrorId : undefined}>
              <SelectValue placeholder="Environment" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel>Environment</SelectLabel>
                {props.environments.map(environment => <SelectItem key={environment} value={environment}>{environment}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
          {!hasEnvironment && <FieldError id={envErrorId}>Choose an environment</FieldError>}
        </Field>
        <FieldSet className="ui-grid ui-grid-cols-2 ui-gap-2">
          <FieldLegend>Secret</FieldLegend>
          <Field>
            <Input autoFocus data-autofocus aria-label="Name" placeholder="YOUR_VARIABLE" value={name} disabled={props.busy} onChange={e => setName(e.target.value)} {...plainInput}
              aria-invalid={name.length > 0 && problem !== null} aria-describedby={name.length > 0 && problem !== null ? errorId : undefined} data-testid="add-name" />
            {name.length > 0 && problem !== null && <FieldError id={errorId}>{problem}</FieldError>}
          </Field>
          <Field>
            <PasswordInput id={valueId} aria-label="Value" value={value} disabled={props.busy} placeholder="Secret value"
              onChange={event => setValue(event.target.value)} data-testid="add-value"
              aria-invalid={value.length > 0 && valueProblem !== null}
              aria-describedby={value.length > 0 && valueProblem !== null ? `${valueId}-error` : undefined} />
            {value.length > 0 && valueProblem !== null && <FieldError id={`${valueId}-error`}>{valueProblem}</FieldError>}
          </Field>
        </FieldSet>
      </DialogScrollArea>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={props.busy} onClick={props.onCancel} data-testid="add-cancel">Cancel</Button>
        <Button type="submit" disabled={props.busy || !hasEnvironment || problem !== null || props.blocked !== null || valueProblem !== null}
          aria-describedby={props.draft !== null ? targetId : undefined} data-testid="add-enter-value">Save secret</Button>
      </DialogFooter>
    </DialogForm>
  )
}

function EntryRow({ entry, project, busy, actions, onDialog }: {
  onDialog: (kind: 'edit' | 'delete') => void
  entry: EntrySummary
  project: PaneProject
  busy: boolean
  actions: Actions
}): React.JSX.Element {
  const [menu, setMenu] = useState(false)
  const id = project.id as string
  // The initial value can be timestamped just before the entry is created.
  const updated = Date.parse(entry.updated_at) > Date.parse(entry.created_at)
  const timestamp = updated ? entry.updated_at : entry.created_at
  return (
    <li className="entry" data-entry={entry.name}>
      <div className="entry-main">
        <div className="entry-label">
        <div className="entry-name-row">
          <CopyButton key={entry.name} className="entry-name-copy" data-copy-name={entry.name} aria-label={`Copy name ${entry.name}`} onCopy={() => actions.copyName(entry.name)}>
            <span className="entry-name mono" title={entry.name}>{entry.name}</span>
          </CopyButton>
        </div>
        </div>
      </div>
      <time className="entry-date muted" dateTime={timestamp}>{new Date(timestamp).toLocaleDateString()}</time>
      {entry.empty ? (
        <div className="entry-value">
          <Badge variant="warning" className="ui-mx-1 ui-size-4 ui-shrink-0 ui-justify-center ui-rounded-full ui-p-0 ui-font-bold" aria-hidden="true">!</Badge>
          <span className="entry-empty-label">Empty</span>
        </div>
      ) : <EntryValue key={`${entry.env}:${entry.name}:${entry.updated_at}`} projectId={id} entry={entry} busy={busy} actions={actions} />}
      <div className="entry-actions">
        <Menu open={menu} onOpenChange={setMenu} tooltip="More actions"
          trigger={<Button type="button" variant="ghost" size="icon" aria-label={`More for ${entry.name}`} disabled={busy}
            data-more={entry.name}><MoreHorizontal aria-hidden="true" /></Button>}
          items={[
              { label: 'Edit', onSelect: () => onDialog('edit') },
              { label: 'Delete', danger: true, onSelect: () => onDialog('delete') },
            ]} />
      </div>
    </li>
  )
}
