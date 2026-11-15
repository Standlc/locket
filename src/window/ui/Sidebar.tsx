/** Sidebar: project navigation, the draft entry, New project and Sessions. */
import { Plus, ShieldCheck } from 'lucide-react'
import type { ProjectSummary } from '../../protocol.js'
import type { DraftProject, View } from './App.js'
import { scopeSummary } from './format.js'
import { Tip } from './Parts.js'
import { Button } from '@/components/ui/button'

export function Sidebar(props: {
  projects: ProjectSummary[]
  draft: DraftProject | null
  view: View
  sessionCount: number
  onSelect: (id: string) => void
  onDraft: () => void
  onNew: () => void
  onSessions: () => void
}): React.JSX.Element {
  const { projects, draft, view } = props
  return (
    <aside className="side" aria-label="Projects">
      <div className="side-section-heading">
        <span className="side-label">Projects</span>
        <Tip content="New project"><Button type="button" variant="ghost" size="icon" className="new-project" onClick={e => { e.currentTarget.focus(); props.onNew() }} aria-label="New project"
          aria-haspopup="dialog" data-testid="new-project"><Plus aria-hidden="true" /></Button></Tip>
      </div>
      <nav className="projects" aria-label="Project list">
        {draft !== null && (
          <button type="button" className="nav-item project draft" aria-current={view.kind === 'draft' ? 'page' : undefined}
            onClick={props.onDraft} data-testid="draft-entry">
            <span className="project-label" title={scopeSummary([draft.scope])}><span className="project-name" title={draft.name}>{draft.name}</span></span>
            <span className="draft-status" title="Not saved yet">Draft</span>
          </button>
        )}
        {projects.map(p => (
          <button type="button" key={p.id} className="nav-item project"
            aria-current={view.kind === 'project' && view.id === p.id ? 'page' : undefined}
            onClick={() => props.onSelect(p.id)} data-project={p.name}>
            <span className="project-label" title={scopeSummary(p.scopes)}><span className="project-name" title={p.name}>{p.name}</span></span>
            {p.entries.length > 0 && <span className="project-count" title={`${p.entries.length} secrets`}>{p.entries.length}</span>}
          </button>
        ))}
        {projects.length === 0 && draft === null && <div className="side-empty">Your projects will appear here.</div>}
      </nav>
      <div className="side-spacer" />
      <div className="side-navigation">
        <button type="button" className="nav-item sessions-entry" aria-current={view.kind === 'sessions' ? 'page' : undefined}
          onClick={props.onSessions} data-testid="sessions-entry">
          <ShieldCheck className="project-icon" aria-hidden="true" />
          <span className="project-label"><span className="project-name">Sessions</span></span>
          <span className="project-count" title={`${props.sessionCount} active sessions`}>{props.sessionCount}</span>
        </button>
      </div>
    </aside>
  )
}
