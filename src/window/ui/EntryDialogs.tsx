/** Edit a secret in the same compact form as Add; revealing its stored value requires native approval. */
import { useId, useState } from 'react'
import type { EntrySummary } from '../../protocol.js'
import type { Actions } from './App.js'
import { Dialog, plainInput } from './Parts.js'
import { entryNameProblem, type PaneProject } from './ProjectPane.js'
import { PasswordInput, secretValueProblem } from './PasswordInput.js'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'

export function EditEntry({ entry, project, busy, actions, onClose }: {
  entry: EntrySummary
  project: PaneProject
  busy: boolean
  actions: Actions
  onClose: () => void
}): React.JSX.Element {
  const [name, setName] = useState(entry.name)
  const [env, setEnv] = useState(entry.env)
  // null means the stored value has not been requested or replaced.
  const [value, setValue] = useState<string | null>(null)
  const [originalValue, setOriginalValue] = useState<string | null>(null)
  const id = useId()
  const nameProblem = entryNameProblem(name) ?? (project.entries.some(e => e.id !== entry.id && e.env === env && e.name === name)
    ? `${name} already exists in ${env}` : null)
  const hasEnvironment = project.environments.some(e => e.name === env)
  const valueProblem = value ? secretValueProblem(value) : null
  const valueChanged = value !== null && (originalValue !== null ? value !== originalValue : value !== '')
  const changed = name !== entry.name || env !== entry.env || valueChanged
  const canSave = !busy && changed && nameProblem === null && hasEnvironment && valueProblem === null
  const reveal = async (): Promise<boolean> => {
    if (project.id === null) return false
    const saved = await actions.revealEditValue(project.id, entry.env, entry.name)
    if (saved === null) return false
    setOriginalValue(saved)
    if (!valueChanged) setValue(saved)
    return true
  }
  const save = async (): Promise<void> => {
    if (!canSave || project.id === null) return
    if (await actions.editEntry({ projectId: project.id, env: entry.env, name: entry.name,
      ...(name !== entry.name ? { toName: name } : {}),
      ...(env !== entry.env ? { toEnv: env } : {}),
      ...(valueChanged && value !== null ? { value } : {}),
    })) onClose()
  }
  return (
    <Dialog title="Edit secret" showClose={false} onClose={() => { if (!busy) onClose() }}>
      <form className="form add-form" data-testid="edit-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <div className="field">
          <label className="muted" htmlFor={`${id}-env`}>Environment</label>
          <Select value={hasEnvironment ? env : ''} onValueChange={setEnv} disabled={busy}>
            <SelectTrigger id={`${id}-env`} aria-label="Environment" aria-invalid={!hasEnvironment} aria-describedby={!hasEnvironment ? `${id}-env-error` : undefined}>
              <SelectValue placeholder="Environment" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel>Environment</SelectLabel>
                {project.environments.map(e => <SelectItem key={e.name} value={e.name}>{e.name}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
          {!hasEnvironment && <div className="field-error" id={`${id}-env-error`}>Choose an environment</div>}
        </div>
        <fieldset className="field add-fields-row">
          <legend className="muted">Secret</legend>
          <div className="field">
            <Input autoFocus data-autofocus aria-label="Name" placeholder="YOUR_VARIABLE" value={name} disabled={busy} {...plainInput}
              onChange={event => setName(event.target.value)} data-testid="edit-name"
              aria-invalid={nameProblem !== null} aria-describedby={nameProblem !== null ? `${id}-name-error` : undefined} />
            {nameProblem !== null && <div className="field-error" id={`${id}-name-error`}>{nameProblem}</div>}
          </div>
          <div className="field">
            <PasswordInput aria-label="Value" value={value ?? ''} disabled={busy} placeholder={originalValue === null && !value ? '••••••••' : 'Secret value'}
              onValueChange={setValue} onReveal={reveal} data-testid="edit-value"
              aria-invalid={valueProblem !== null} aria-describedby={valueProblem !== null ? `${id}-value-error` : undefined} />
            {valueProblem !== null && <div className="field-error" id={`${id}-value-error`}>{valueProblem}</div>}
          </div>
        </fieldset>
        <div className="row-actions end">
          <Button type="button" variant="ghost-muted" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" disabled={!canSave} data-testid="edit-save">Save</Button>
        </div>
      </form>
    </Dialog>
  )
}
