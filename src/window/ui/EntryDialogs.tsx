/** Dialogs for one entry: edit (notes, new value), rename, copy to another environment. */
import { useId, useState } from 'react'
import type { EntrySummary, ProjectSummary } from '../../protocol.js'
import type { Actions } from './App.js'
import { Dialog, plainInput } from './Parts.js'
import type { PaneProject } from './ProjectPane.js'
import { entryNameProblem } from './ProjectPane.js'
import { PasswordInput, secretValueProblem } from './PasswordInput.js'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

export function EditEntry({ entry, projectId, projectName, busy, actions, onClose }: {
  entry: EntrySummary
  projectId: string
  projectName: string
  busy: boolean
  actions: Actions
  onClose: () => void
}): React.JSX.Element {
  const [notes, setNotes] = useState(entry.notes ?? '')
  const [changingValue, setChangingValue] = useState(false)
  const [value, setValue] = useState('')
  const valueId = useId()
  const valueProblem = changingValue ? secretValueProblem(value) : null
  const changed = changingValue || notes.trim() !== (entry.notes ?? '')
  const save = async (): Promise<void> => {
    if (busy || !changed || valueProblem !== null) return
    const n = notes.trim()
    if (changingValue) {
      if (await actions.saveValue({ projectId, env: entry.env, createEnv: false },
        { name: entry.name, kind: 'value', notes: n, replace: true, value })) onClose()
    } else {
      if (await actions.request({ type: 'update_entry', project: { id: projectId }, env: entry.env, name: entry.name,
        notes: n.length > 0 ? n : null })) onClose()
    }
  }
  return (
    <Dialog title="Edit secret" description={<SecretContext name={entry.name} location={`${projectName} / ${entry.env}`} />}
      onClose={() => { if (!busy) onClose() }}>
      <form className="form" onSubmit={event => { event.preventDefault(); void save() }}>
        <div className="modal-body">
          {changingValue && <div className="field">
            <label htmlFor={valueId}>New value</label>
            <PasswordInput autoFocus id={valueId} className="mono" value={value} disabled={busy} placeholder="Enter a new value"
              onChange={event => setValue(event.target.value)} data-testid="edit-value"
              aria-invalid={value.length > 0 && valueProblem !== null}
              aria-describedby={value.length > 0 && valueProblem !== null ? `${valueId}-error` : undefined} />
            {value.length > 0 && valueProblem !== null && <div className="field-error" id={`${valueId}-error`}>{valueProblem}</div>}
          </div>}
          <label className="field">
            <span>Notes <span className="muted field-optional">Optional</span></span>
            <Textarea rows={3} placeholder="What is this secret used for?" value={notes} disabled={busy} onChange={e => setNotes(e.target.value)} {...plainInput} data-testid="edit-notes" />
          </label>
        </div>
        <div className="modal-actions spread">
          {!changingValue ? <Button type="button" variant="outline" disabled={busy} data-testid="edit-change-value"
            onClick={() => setChangingValue(true)}>Change value…</Button> : <span />}
          <span className="row-actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy || !changed || valueProblem !== null} data-testid="edit-save">Save changes</Button>
          </span>
        </div>
      </form>
    </Dialog>
  )
}

export function RenameEntry({ entry, projectId, existing, busy, actions, onClose }: {
  entry: EntrySummary
  projectId: string
  existing: string[]
  busy: boolean
  actions: Actions
  onClose: () => void
}): React.JSX.Element {
  const [to, setTo] = useState(entry.name)
  const problem = to === entry.name ? '' : entryNameProblem(to) ?? (existing.includes(to) ? `${to} already exists in ${entry.env}` : null)
  return (
    <Dialog title="Rename secret" description={<SecretContext name={entry.name} />} onClose={onClose}>
      <form className="form" onSubmit={async e => {
        e.preventDefault()
        if (busy || problem !== null) return
        if (await actions.request({ type: 'rename', project: { id: projectId }, env: entry.env, from: entry.name, to })) onClose()
      }}>
        <div className="modal-body">
          <label className="field">
            <span>New name</span>
            <Input className="mono" value={to} onChange={e => setTo(e.target.value)} {...plainInput}
              aria-invalid={problem !== null && problem !== ''} aria-describedby={problem !== null && problem !== '' ? 'rename-entry-error' : undefined}
              data-testid="rename-to" />
          </label>
          {problem !== null && problem !== '' && <div className="field-error" id="rename-entry-error">{problem}</div>}
          <p className="field-hint">Renames this secret in <strong>{entry.env}</strong>. Update any code that uses the old name.</p>
        </div>
        <div className="modal-actions">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy || problem !== null}>Rename</Button>
        </div>
      </form>
    </Dialog>
  )
}

export function CopyEntry({ entry, project, projects, busy, actions, onClose }: {
  entry: EntrySummary
  project: PaneProject
  projects: ProjectSummary[]
  busy: boolean
  actions: Actions
  onClose: () => void
}): React.JSX.Element {
  const targets: { key: string; projectId: string; projectName: string; env: string }[] = []
  for (const p of projects) {
    for (const e of p.environments) {
      if (p.id === project.id && e.name === entry.env) continue
      targets.push({ key: `${p.id}/${e.name}`, projectId: p.id, projectName: p.name, env: e.name })
    }
  }
  const [key, setKey] = useState(targets[0]?.key ?? '')
  const [replace, setReplace] = useState(false)
  const t = targets.find(x => x.key === key)
  const exists = t !== undefined && (projects.find(p => p.id === t.projectId)?.entries.some(x => x.env === t.env && x.name === entry.name) ?? false)
  return (
    <Dialog title="Copy secret" description={<SecretContext name={entry.name} location={`From ${project.name} / ${entry.env}`} />} onClose={onClose}>
      <div className="modal-body">
        {targets.length === 0 ? <div className="note"><strong>Add a destination first</strong><p>Create another environment or project to copy this secret into.</p></div> : (
          <div className="field">
            <label htmlFor="copy-destination">Destination</label>
            <Select value={key} disabled={busy} onValueChange={value => { setKey(value); setReplace(false) }}>
              <SelectTrigger id="copy-destination" data-testid="copy-target"><SelectValue /></SelectTrigger>
              <SelectContent>
                {targets.map(x => <SelectItem key={x.key} value={x.key}>{x.projectName} [{x.env}]</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        )}
        {exists && (
          <label className="check note warn">
            <input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />
            Replace the {entry.name} that is already there
          </label>
        )}
      </div>
      <div className="modal-actions">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="button" disabled={busy || t === undefined || (exists && !replace)} onClick={async () => {
          if (busy || t === undefined) return
          const body: Parameters<Actions['request']>[0] = { type: 'copy_value', project: { id: project.id as string }, name: entry.name, from: entry.env, to: t.env }
          if (t.projectId !== project.id) body.toProject = { id: t.projectId }
          if (replace) body.replace = true
          if (await actions.request(body)) onClose()
        }}>Copy secret</Button>
      </div>
    </Dialog>
  )
}

function SecretContext({ name, location }: { name: string; location?: string }): React.JSX.Element {
  return <span className="secret-context"><span className="mono">{name}</span>{location && <span>{location}</span>}</span>
}
