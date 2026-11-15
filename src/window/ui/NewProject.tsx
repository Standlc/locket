/** New project: choose its folder and name; repository association is automatic and immutable. */
import { useState } from 'react'
import type { ProjectSummary, WindowResponse } from '../../protocol.js'
import type { ScopeRule } from '../../types.js'
import type { Actions } from './App.js'
import { Dialog, plainInput } from './Parts.js'
import { projectNameProblem } from './ProjectPane.js'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

type DirResponse = Extract<WindowResponse, { type: 'dir' }>
type RepositoryRule = Extract<ScopeRule, { kind: 'repo' }>

function repositoryFor(dir: DirResponse | null): RepositoryRule | null {
  if (dir === null) return null
  if (dir.repo !== null) return { kind: 'repo', identity: dir.repo.identity }
  if (dir?.suggestion?.scope.kind === 'repo') return dir.suggestion.scope
  // Vite can refresh this form while the running daemon still describes non-Git folders with legacy path
  // suggestions. The chosen directory is canonical; pre-bind its future repository without a scope option.
  return { kind: 'repo', identity: `dir:${dir.dir.replace(/\/+$/, '')}/.git` }
}

/** The host's resolved result also catches old remote identities for this local repository. */
function ownerOf(dir: DirResponse | null, repository: RepositoryRule | null, projects: readonly ProjectSummary[]): ProjectSummary | undefined {
  if (dir === null || repository === null) return undefined
  if (dir.resolved.kind === 'project' && dir.resolved.rule.kind === 'repo') {
    const id = dir.resolved.projectId
    const resolved = projects.find(project => project.id === id)
    if (resolved !== undefined) return resolved
  }
  const identities = new Set([repository.identity])
  if (dir.repo !== null) {
    identities.add(dir.repo.identity)
    identities.add(`dir:${dir.repo.commonDir}`)
  }
  return projects.find(project => project.scopes.some(scope => scope.kind === 'repo' && identities.has(scope.identity)))
}

export function NewProject({ projects, busy, actions, onCancel, onCreated }: {
  projects: ProjectSummary[]
  busy: boolean
  actions: Actions
  onCancel: () => void
  onCreated: (id: string) => void
}): React.JSX.Element {
  const [name, setName] = useState('')
  const [dir, setDir] = useState<DirResponse | null>(null)
  const repository = repositoryFor(dir)
  const owner = ownerOf(dir, repository, projects)
  const problem = projectNameProblem(name, projects)
  const canCreate = !busy && problem === null && repository !== null && owner === undefined

  return (
    <Dialog title="New project" onClose={() => { if (!busy) onCancel() }} wide>
      <form className="form" data-testid="new-project-form" aria-busy={busy} onSubmit={async e => {
        e.preventDefault()
        if (!canCreate || repository === null) return
        const response = await actions.request({ type: 'project_add', name, scopes: [repository] })
        if (response?.type === 'project') onCreated(response.project.id)
      }}>
        <div className="modal-body">
          <div className="folder-picker">
            <div className="folder-picker-copy"><div className="section-heading">Project folder</div></div>
            <Button type="button" variant="outline" disabled={busy} data-autofocus data-testid="choose-folder" onClick={async () => {
              const selected = await actions.chooseFolder()
              if (selected === null) return
              setDir(selected)
              if (name.length === 0 && selected.suggestion !== null) setName(selected.suggestion.name)
            }}>Choose folder…</Button>
            <span className="folder-path mono" data-testid="chosen-dir">{dir?.dir ?? 'No folder chosen'}</span>
          </div>
          {owner !== undefined && <p className="field-error">This {dir?.repo ? 'repository' : 'folder'} already belongs to {owner.name}.</p>}
          {dir !== null && repository === null && <p className="field-error">Choose a project folder.</p>}
          <label className="field">
            <span>Project name</span>
            <Input value={name} placeholder="my-app" disabled={busy} onChange={e => setName(e.target.value.trim())} {...plainInput}
              aria-invalid={name.length > 0 && problem !== null} aria-describedby={name.length > 0 && problem !== null ? 'new-project-name-error' : undefined}
              data-testid="new-name" />
          </label>
          {name.length > 0 && problem !== null && <div className="field-error" id="new-project-name-error">{problem}</div>}
        </div>
        <div className="modal-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button type="submit" disabled={!canCreate} data-testid="new-continue">Create project</Button>
        </div>
      </form>
    </Dialog>
  )
}
