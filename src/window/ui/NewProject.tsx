/** New project: choose its folder and name; repository association is automatic and immutable. */
import { useState } from 'react'
import type { ProjectSummary, WindowResponse } from '../../protocol.js'
import type { ScopeRule } from '../../types.js'
import type { Actions } from './App.js'
import { Dialog, DialogScrollArea, plainInput, useDialogExit } from './Parts.js'
import { projectNameProblem } from './ProjectPane.js'
import { Button } from '@/components/ui/button'
import { DialogFooter, DialogForm } from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'

type DirResponse = Extract<WindowResponse, { type: 'dir' }>
type RepositoryRule = Extract<ScopeRule, { kind: 'repo' }>

function repositoryFor(dir: DirResponse | null): RepositoryRule | null {
  if (dir === null) return null
  return dir.suggestion?.scope ?? null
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

export function NewProject({ projects, busy, actions, onClose, onCreated }: {
  projects: ProjectSummary[]
  busy: boolean
  actions: Actions
  onClose: () => void
  onCreated: (id: string) => void
}): React.JSX.Element {
  const dialog = useDialogExit(onClose)
  const [name, setName] = useState('')
  const [dir, setDir] = useState<DirResponse | null>(null)
  const repository = repositoryFor(dir)
  const owner = ownerOf(dir, repository, projects)
  const problem = projectNameProblem(name, projects)
  const canCreate = !busy && problem === null && repository !== null && owner === undefined

  return (
    <Dialog title="New project" dialog={dialog} busy={busy}>
      <DialogForm data-testid="new-project-form" aria-busy={busy} onSubmit={async e => {
        e.preventDefault()
        if (!canCreate || repository === null) return
        const response = await actions.request({ type: 'project_add', name, scopes: [repository] })
        if (response?.type === 'project') {
          onCreated(response.project.id)
          dialog.close()
        }
      }}>
        <DialogScrollArea>
          <div className="ui-flex ui-flex-wrap ui-items-center ui-gap-3 ui-rounded ui-border ui-border-solid ui-border-border ui-bg-card ui-p-3">
            <span className="ui-min-w-40 ui-flex-1 ui-font-semibold">Project folder</span>
            <Button type="button" variant="outline" disabled={busy} data-autofocus data-testid="choose-folder" onClick={async () => {
              const selected = await actions.chooseFolder()
              if (selected === null) return
              setDir(selected)
              if (name.length === 0 && selected.suggestion !== null) setName(selected.suggestion.name)
            }}>Choose folder…</Button>
            <span className="ui-basis-full ui-font-mono ui-text-[11px] ui-leading-4 ui-text-muted-foreground" data-testid="chosen-dir">{dir?.dir ?? 'No folder chosen'}</span>
          </div>
          {owner !== undefined && <FieldError>This {dir?.repo ? 'repository' : 'folder'} already belongs to {owner.name}.</FieldError>}
          {dir !== null && repository === null && <FieldError>Choose a project folder.</FieldError>}
          <Field>
            <FieldLabel htmlFor="new-project-name">Project name</FieldLabel>
            <Input id="new-project-name" value={name} placeholder="my-app" disabled={busy} onChange={e => setName(e.target.value.trim())} {...plainInput}
              aria-invalid={name.length > 0 && problem !== null} aria-describedby={name.length > 0 && problem !== null ? 'new-project-name-error' : undefined}
              data-testid="new-name" />
          </Field>
          {name.length > 0 && problem !== null && <FieldError id="new-project-name-error">{problem}</FieldError>}
        </DialogScrollArea>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={dialog.close}>Cancel</Button>
          <Button type="submit" disabled={!canCreate} data-testid="new-continue">Create project</Button>
        </DialogFooter>
      </DialogForm>
    </Dialog>
  )
}
