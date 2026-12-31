/** Project settings: project name, environments, default environment, and deletion. */
import { useEffect, useId, useRef, useState, type ComponentProps } from 'react'
import { ChevronDown } from 'lucide-react'
import type { ProjectSummary, WindowResponse } from '../../protocol.js'
import { NAME_RE } from '../../types.js'
import type { Actions } from './App.js'
import { plural } from './format.js'
import { Confirm, Dialog, DialogScrollArea, plainInput, useDialogExit } from './Parts.js'
import type { PaneProject } from './ProjectPane.js'
import { envNameProblem, projectNameProblem } from './ProjectPane.js'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

function SettingsSection({ className, ...props }: ComponentProps<'section'>) {
  return <section className={cn(
    'ui-flex ui-flex-col ui-gap-2 ui-border-0 ui-border-b ui-border-solid ui-border-border ui-pb-5 last:ui-border-b-0 last:ui-pb-0',
    className
  )} {...props} />
}

function InlineForm({ className, ...props }: ComponentProps<'form'>) {
  return <form className={cn('ui-flex ui-flex-wrap ui-items-center ui-gap-2 [&>input]:ui-min-w-[130px] [&>input]:ui-flex-1', className)} {...props} />
}

type Pending =
  | { kind: 'remove-project' }
  | { kind: 'remove-env'; env: string; count: number }
  | null

export function ProjectSettings({ project, projects, busy, actions, onClose }: {
  project: PaneProject & { id: string }
  projects: ProjectSummary[]
  busy: boolean
  actions: Actions
  onClose: () => void
}): React.JSX.Element {
  const dialog = useDialogExit(onClose)
  const id = project.id
  const showDefaultEnvironment = project.environments.length > 1
  const [name, setName] = useState(project.name)
  const [renaming, setRenaming] = useState<{ from: string; to: string } | null>(null)
  const [injecting, setInjecting] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending>(null)
  const [skill, setSkill] = useState<Extract<WindowResponse, { type: 'skill_installed' }> | null>(null)
  const [restoreFocus, setRestoreFocus] = useState<string | null>(null)
  const triggers = useRef(new Map<string, HTMLButtonElement>())
  const others = projects.filter(p => p.id !== id)
  const nameProblem = name === project.name ? null : projectNameProblem(name, others)

  const rememberTrigger = (key: string) => (node: HTMLButtonElement | null): void => {
    if (node === null) triggers.current.delete(key)
    else triggers.current.set(key, node)
  }
  useEffect(() => {
    if (restoreFocus === null || busy || pending !== null) return
    const trigger = triggers.current.get(restoreFocus) ?? triggers.current.get('done')
    if (trigger === undefined || !trigger.isConnected) return
    const disclosure = trigger.closest('details')
    if (disclosure !== null) disclosure.open = true
    trigger.focus({ preventScroll: true })
    setRestoreFocus(null)
  }, [restoreFocus, busy, pending, project])

  return (
    <Dialog title={`${project.name} settings`} dialog={dialog}>
      <DialogScrollArea>
        <SettingsSection>
          <h3 className="ui-text-xs ui-font-semibold ui-leading-[18px]"><FieldLabel className="ui-font-semibold" htmlFor="settings-project-name">Project name</FieldLabel></h3>
          <InlineForm onSubmit={e => {
            e.preventDefault()
            if (nameProblem !== null || name === project.name) return
            void actions.request({ type: 'project_rename', project: { id }, to: name })
          }}>
            <Input id="settings-project-name" value={name} onChange={e => setName(e.target.value.trim())} {...plainInput} aria-label="Project name"
              aria-invalid={nameProblem !== null} aria-describedby={nameProblem !== null ? 'settings-name-error' : undefined} data-testid="settings-name" />
            <Button type="submit" variant="outline" disabled={busy || nameProblem !== null || name === project.name}>Rename</Button>
          </InlineForm>
          {nameProblem !== null && <FieldError id="settings-name-error">{nameProblem}</FieldError>}
        </SettingsSection>

        {showDefaultEnvironment && <SettingsSection>
          <h3 className="ui-text-xs ui-font-semibold ui-leading-[18px]"><FieldLabel className="ui-font-semibold" htmlFor="settings-default-env">Default environment</FieldLabel></h3>
          <FieldDescription id="settings-default-description">Used by <code>locket run</code> when you don’t pass <code>--env</code>.</FieldDescription>
          <Select value={project.default_env ?? ':none:'} disabled={busy} onValueChange={value => {
              const env = value === ':none:' ? null : value
              void actions.request({ type: 'env_default', project: { id }, env })
            }}>
            <SelectTrigger ref={rememberTrigger('default')} id="settings-default-env" aria-label="Default environment" aria-describedby="settings-default-description" data-testid="settings-default"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value=":none:">Always choose an environment</SelectItem>
              {project.environments.map(e => <SelectItem key={e.name} value={e.name}>{e.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </SettingsSection>}

        <SettingsSection>
          <h3 className="ui-text-xs ui-font-semibold ui-leading-[18px]">Environments</h3>
          <ul className="ui-m-0 ui-list-none ui-rounded ui-border ui-border-solid ui-border-border ui-p-0">
            {project.environments.map(e => {
              const count = project.entries.filter(x => x.env === e.name).length
              const renameProblem = renaming?.from === e.name && renaming.to.trim() !== e.name
                ? envNameProblem(renaming.to.trim(), project.environments.map(x => x.name)) : null
              const renameErrorId = `settings-env-error-${id}-${e.name}`
              return (
                <li key={e.name} className="ui-border-0 ui-border-t ui-border-solid ui-border-border first:ui-border-t-0">
                  <details className="ui-group/environment">
                    <summary className="ui-flex ui-list-none ui-items-center ui-gap-2.5 ui-px-3 ui-py-2 ui-font-medium [&::-webkit-details-marker]:ui-hidden">
                      <span className="ui-flex-1 ui-font-mono">{e.name}</span>
                      {showDefaultEnvironment && e.name === project.default_env && <Badge variant="secondary">Default</Badge>}
                      <span className="ui-text-muted-foreground">{plural(count, 'secret')}</span>
                      <ChevronDown className="ui-size-3.5 ui-text-muted-foreground group-open/environment:ui-rotate-180" aria-hidden="true" />
                    </summary>
                    <div className="ui-flex ui-flex-col ui-gap-3 ui-px-3 ui-pb-3 ui-pt-1">
                      {renaming?.from === e.name ? (
                        <Field>
                          <FieldLabel htmlFor={`settings-env-name-${e.name}`}>New name</FieldLabel>
                          <InlineForm onSubmit={async ev => {
                            ev.preventDefault()
                            const to = renaming.to.trim()
                            if (busy || envNameProblem(to, project.environments.map(x => x.name)) !== null) return
                            const response = await actions.request({ type: 'env_rename', project: { id }, from: e.name, to })
                            if (response !== null) { setRenaming(null); setRestoreFocus(`rename:${to}`) }
                          }}>
                            <Input id={`settings-env-name-${e.name}`} autoFocus disabled={busy} value={renaming.to} onChange={ev => setRenaming({ from: e.name, to: ev.target.value })} {...plainInput} aria-label="New name"
                              aria-invalid={renameProblem !== null} aria-describedby={renameProblem !== null ? renameErrorId : undefined} />
                            <Button type="submit" disabled={busy || renameProblem !== null || renaming.to.trim() === e.name}>Rename</Button>
                            <Button type="button" variant="ghost" disabled={busy} onClick={() => { setRenaming(null); setRestoreFocus(`rename:${e.name}`) }}>Cancel</Button>
                          </InlineForm>
                          {renameProblem !== null && <FieldError id={renameErrorId}>{renameProblem}</FieldError>}
                        </Field>
                      ) : injecting === e.name ? (
                        <InjectAs env={e.name} value={e.inject_as ?? null} busy={busy} onCancel={() => { setInjecting(null); setRestoreFocus(`variable:${e.name}`) }} onSave={async (v) => {
                          const response = await actions.request({ type: 'env_update', project: { id }, name: e.name, inject_as: v })
                          if (response !== null) { setInjecting(null); setRestoreFocus(`variable:${e.name}`) }
                        }} />
                      ) : (
                        <>
                          <FieldDescription>{e.inject_as !== undefined ? <>Commands receive <code>{e.inject_as}={e.name}</code>.</> : 'Optionally pass this environment’s name to your commands.'}</FieldDescription>
                          <div className="ui-flex ui-flex-wrap ui-items-center ui-gap-2">
                            <Button ref={rememberTrigger(`variable:${e.name}`)} type="button" variant="outline" disabled={busy} onClick={() => setInjecting(e.name)}>Environment variable…</Button>
                            <Button ref={rememberTrigger(`rename:${e.name}`)} type="button" variant="outline" disabled={busy} onClick={() => setRenaming({ from: e.name, to: e.name })}>Rename</Button>
                            <Button type="button" variant="destructive-ghost" disabled={busy} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setPending({ kind: 'remove-env', env: e.name, count }) }}>Remove</Button>
                          </div>
                        </>
                      )}
                    </div>
                  </details>
                </li>
              )
            })}
          </ul>
        </SettingsSection>

        <SettingsSection>
          <h3 className="ui-text-xs ui-font-semibold ui-leading-[18px]">Agent skill</h3>
          <FieldDescription>Give Codex and Claude Code instructions for running commands with this project’s secrets.</FieldDescription>
          <Button type="button" variant="outline" className="ui-self-start" disabled={busy} aria-haspopup="dialog" onClick={async () => {
            setSkill(null)
            setSkill(await actions.installAgentSkill(id))
          }}>Add agent skill…</Button>
          {skill && <FieldDescription className="ui-break-words" role="status">
            {skill.created === 0 ? 'Already installed in ' : 'Agent skill added to '}<code>{skill.directory}</code>.
            {skill.created > 0 && ' Commit the skill files to share them with your team.'}
          </FieldDescription>}
        </SettingsSection>

        <SettingsSection className="ui-grid ui-grid-cols-[minmax(0,1fr)_auto] ui-items-center ui-gap-x-4">
          <div><h3 className="ui-text-xs ui-font-semibold ui-leading-[18px] ui-text-destructive">Remove project</h3><FieldDescription>Permanently delete this project and all its secrets.</FieldDescription></div>
          <Button type="button" variant="destructive-outline" disabled={busy} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setPending({ kind: 'remove-project' }) }} data-testid="remove-project">
            Remove project…
          </Button>
        </SettingsSection>
      </DialogScrollArea>
      <DialogFooter>
        <Button ref={rememberTrigger('done')} type="button" onClick={dialog.close}>Done</Button>
      </DialogFooter>
      {pending?.kind === 'remove-project' && (
        <Confirm title={`Remove ${project.name}?`} action={project.entries.length > 0 ? `Remove it and its ${plural(project.entries.length, 'secret')}` : 'Remove'} danger
          body={<p>{project.entries.length > 0 ? `${project.name} has ${plural(project.entries.length, 'secret')}. They are deleted with it.` : `${project.name} has no secrets.`} Its approvals and tokens end.</p>}
          onClose={() => setPending(null)}
          onConfirm={async () => {
            const response = await actions.request({ type: 'project_remove', project: { id }, deleteEntries: project.entries.length > 0 })
            if (response !== null) dialog.close()
            return response !== null
          }} />
      )}
      {pending?.kind === 'remove-env' && (
        <Confirm title={`Remove ${pending.env}?`} action={pending.count > 0 ? `Remove it and its ${plural(pending.count, 'secret')}` : 'Remove'} danger
          body={<p>{pending.count > 0 ? `${project.name} [${pending.env}] has ${plural(pending.count, 'secret')}. They are deleted with it.` : `${project.name} [${pending.env}] has no secrets.`}</p>}
          onClose={() => setPending(null)}
          onConfirm={async () => {
            const response = await actions.request({ type: 'env_remove', project: { id }, name: pending.env, deleteEntries: pending.count > 0 })
            if (response !== null) setRestoreFocus('default')
            return response !== null
          }} />
      )}
    </Dialog>
  )
}

/** The `inject_as` variable of one environment (runs get VAR=<env name>). */
function InjectAs({ env, value, busy, onSave, onCancel }: { env: string; value: string | null; busy: boolean; onSave: (v: string | null) => Promise<void>; onCancel: () => void }): React.JSX.Element {
  const [v, setV] = useState(value ?? '')
  const errorId = useId()
  const inputId = useId()
  const hintId = useId()
  const t = v.trim()
  const bad = t.length > 0 && !NAME_RE.test(t)
  return (
    <Field>
      <FieldLabel htmlFor={inputId}>Variable for {env}</FieldLabel>
      <InlineForm onSubmit={e => { e.preventDefault(); if (!busy && !bad) void onSave(t.length > 0 ? t : null) }}>
        <Input id={inputId} autoFocus disabled={busy} className="ui-font-mono" placeholder="APP_ENV" value={v} onChange={e => setV(e.target.value)} {...plainInput} aria-label={`Variable for ${env}`}
          aria-invalid={bad} aria-describedby={bad ? errorId : hintId} />
        <Button type="submit" disabled={busy || bad}>Save</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </InlineForm>
      <FieldDescription id={hintId}>Commands receive <code>{t.length > 0 && !bad ? t : 'APP_ENV'}={env}</code>. Leave blank to stop passing this variable.</FieldDescription>
      {bad && <FieldError id={errorId}>Use letters, digits and underscores; start with a letter or underscore.</FieldError>}
    </Field>
  )
}
