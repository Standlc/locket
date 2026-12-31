/**
 * The window UI (ARCHITECTURE §15.4): one window for the whole vault. State comes from the agent through the native
 * bridge (`status`, `list`, `grants_list`, polled every 2 s while visible and after every operation); the page keeps
 * only what the user is doing (selection, drafts, open forms), including newly typed or selected import-file
 * drafts until their form closes. Rows and Edit receive saved values only after fresh native reveal approval;
 * passphrases and tokens stay native, and ordinary agent replies are metadata only. A vault other than the account's
 * default one (the `ready` reply's `vault`) is named on every screen: a badge in the title-bar band, and the unlock
 * and setup screens.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BridgeCall, BridgeEvent, BridgeReply, GrantView, ImportEntry, ProjectSummary, StatusResponse, TokenView, WindowRequestBody,
  WindowResponse,
  WindowSessionState,
} from '../../protocol.js'
import type { ScopeRule, WindowSelection } from '../../types.js'
import type { Bridge } from './bridge.js'
import { parseImportFile } from '../../import-file.js'
import { SecretsError } from '../../types.js'
import { Sidebar } from './Sidebar.js'
import { Button } from '@/components/ui/button'
import { FolderPlus, Plus, Terminal } from 'lucide-react'
import { ProjectPane, type PaneProject } from './ProjectPane.js'
import { NewProject } from './NewProject.js'
import { Sessions } from './Sessions.js'
import { AgentDown, LockedScreen, SetupScreen, Starting, VaultBadge } from './Screens.js'
import { ApprovalOverlay, AppNotice, type Notice } from './Parts.js'
import { FeedbackProvider } from './feedback.js'
import { TooltipProvider } from '@/components/ui/tooltip'

export const DRAFT_KEY = '__draft__'

export interface DraftProject {
  name: string
  scope: ScopeRule
}

/** The draft pane's key: a draft for another scope is another pane, so changing the scope closes any open form. */
export function draftKey(draft: DraftProject): string {
  return `${DRAFT_KEY}:${draft.scope.identity}`
}

/**
 * The draft after a `create` selection that names no saved project. Any process of this user can send one over
 * window.sock; App applies it only while no draft form is open (draftForm). The same scope keeps the draft as the
 * user left it, name included. Another scope replaces it, and its pane remounts (draftKey).
 */
export function nextDraft(current: DraftProject | null, sel: { name: string; scope: ScopeRule }): DraftProject {
  return current !== null && current.scope.identity === sel.scope.identity ? current : { name: sel.name, scope: sel.scope }
}

export type View =
  | { kind: 'project'; id: string }
  | { kind: 'draft' }
  | { kind: 'sessions' }
  | { kind: 'none' }

export interface AppProps {
  bridge: Bridge
  /** Poll interval in ms; 0 turns polling off (tests drive refreshes through operations). */
  pollMs?: number
  now?: () => number
}

export interface Actions {
  reveal(projectId: string, env: string, name: string): Promise<{ value: string; hidesInSeconds: number } | null>
  copy(projectId: string, env: string, name: string): Promise<boolean | null>
  copyName(name: string): Promise<boolean>
  saveValue(entry: { projectId: string | null; env: string; name: string; value: string }): Promise<boolean>
  editEntry(entry: Omit<Extract<BridgeCall, { call: 'edit_entry' }>, 'call'>): Promise<boolean>
  revealEditValue(projectId: string, env: string, name: string): Promise<string | null>
  chooseImportFile(projectId: string): Promise<{ name: string; entries: ImportEntry[] } | null>
  installAgentSkill(projectId: string): Promise<Extract<WindowResponse, { type: 'skill_installed' }> | null>
  importValues(projectId: string, env: string, entries: ImportEntry[]): Promise<boolean>
  request(body: WindowRequestBody): Promise<WindowResponse | null>
  chooseFolder(): Promise<Extract<WindowResponse, { type: 'dir' }> | null>
}

function errorNotice(r: Extract<BridgeReply, { ok: false }>): Notice | null {
  if ('cancelled' in r) return null
  return { text: r.error.message, hints: r.error.hints ?? [] }
}

function useLatest<T>(v: T): { readonly current: T } {
  const ref = useRef(v)
  ref.current = v
  return ref
}

export function App({ bridge, pollMs = 2000, now = Date.now }: AppProps): React.JSX.Element {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null)
  const [sessions, setSessions] = useState<{ grants: GrantView[]; tokens: TokenView[] } | null>(null)
  const [agentDown, setAgentDown] = useState<Notice | null>(null)
  const [view, setView] = useState<View>({ kind: 'none' })
  const [newProjectOpen, setNewProjectOpen] = useState(false)
  const [draft, setDraft] = useState<DraftProject | null>(null)
  const [tabs, setTabs] = useState<Record<string, string>>({})
  const [waiting, setWaiting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [updateVersion, setUpdateVersion] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [windowSession, setWindowSession] = useState<WindowSessionState | null>(null)
  /** The vault's path when the host says it is not the account's default one (the `ready` reply). */
  const [vault, setVault] = useState<string | null>(null)
  const initialUnlockAttempted = useRef(false)

  /** A selection from the host (launch, or a second `locket`) waiting for the projects to be known. */
  const [pendingSel, setPendingSel] = useState<WindowSelection | null>(null)
  /** A draft's Add-secret or new-environment form is open (ProjectPane onDraftForm): pendingSel waits for it. */
  const [draftForm, setDraftForm] = useState(false)
  const [readyDone, setReadyDone] = useState(false)

  const viewRef = useLatest(view)
  const busyRef = useRef(false)
  /** Bumped by every operation: a poll that started before it is stale and dropped. */
  const epoch = useRef(0)

  const req = useCallback((body: WindowRequestBody) => bridge.call({ call: 'request', body }), [bridge])

  // ---------------------------------------------------------------------------------------------- data from the agent

  const refresh = useCallback(async (): Promise<void> => {
    const mine = epoch.current
    const st = await req({ type: 'status' })
    if (mine !== epoch.current) return
    if (!st.ok) {
      if (!('cancelled' in st) && st.error.code === 'agent_unavailable') setAgentDown(errorNotice(st))
      setWindowSession(null)
      setLoaded(true)
      return
    }
    if (st.response?.type !== 'status') return
    const s = st.response
    setAgentDown(null)
    setStatus(s)
    if (s.vaultExists && s.vaultFormat === 2) {
      const session = await bridge.call({ call: 'window_session', action: 'status' })
      if (mine !== epoch.current) return
      if (session.ok && session.session !== undefined) setWindowSession(session.session)
      else {
        setWindowSession({ unlocked: false, available: false, expiresAt: null,
          reason: !session.ok && !('cancelled' in session) ? session.error.message : 'Unable to check this app’s authentication.' })
      }
      const l = await req({ type: 'list' })
      if (mine !== epoch.current) return
      if (l.ok && l.response?.type === 'list') setProjects(l.response.projects)
      if (viewRef.current.kind === 'sessions') {
        const g = await req({ type: 'grants_list' })
        if (mine === epoch.current && g.ok && g.response?.type === 'grants') setSessions({ grants: g.response.grants, tokens: g.response.tokens })
      }
    } else {
      setProjects(null)
      setWindowSession(null)
    }
    setLoaded(true)
  }, [bridge, req, viewRef])

  // ---------------------------------------------------------------------------------------------- selection

  /** The user picked something: remembered for the next launch (window.json), and any old notice goes away. */
  const select = useCallback((v: View): void => {
    setView(v)
    setNotice(null)
    if (v.kind === 'project') void bridge.call({ call: 'remember_selection', projectId: v.id })
  }, [bridge])

  // Applies a pending selection once the projects are known and no draft form is open; keeps the view on a project
  // that exists.
  useEffect(() => {
    if (projects === null) return
    if (pendingSel !== null) {
      // Applying it now could close the draft's form and lose what the user typed.
      if (draftForm) return
      setPendingSel(null)
      const sel = pendingSel
      if (sel.kind === 'create') {
        const existing = projects.find(p => p.scopes.some(r => r.identity === sel.scope.identity))
        if (existing !== undefined) {
          setView({ kind: 'project', id: existing.id })
        } else {
          setDraft(current => nextDraft(current, sel))
          setView({ kind: 'draft' })
        }
        return
      }
      if (sel.kind === 'project' && projects.some(p => p.id === sel.projectId)) {
        setView({ kind: 'project', id: sel.projectId })
        return
      }
      // `last` (or a project that is gone): stay on a project that exists, else the first one.
      if (view.kind === 'project' && projects.some(p => p.id === view.id)) return
      const first = projects[0]
      setView(first !== undefined ? { kind: 'project', id: first.id } : { kind: 'none' })
      return
    }
    if (!readyDone) return
    // A selected project that went away (removed in a terminal), or nothing selected yet: the first project.
    if ((view.kind === 'project' && !projects.some(p => p.id === view.id)) || view.kind === 'none') {
      const first = projects[0]
      const next: View = first !== undefined ? { kind: 'project', id: first.id } : { kind: 'none' }
      if (next.kind !== view.kind || (next.kind === 'project' && view.kind === 'project' && next.id !== view.id)) setView(next)
    }
  }, [projects, pendingSel, draftForm, readyDone, view])

  // ---------------------------------------------------------------------------------------------- bridge events, polling

  useEffect(() => {
    const off = bridge.subscribe((e: BridgeEvent) => {
      if (e.event === 'select') setPendingSel(e.selection)
      else if (e.event === 'update') setUpdateVersion(e.version)
      else if (e.event === 'approval') setWaiting(e.state === 'waiting')
      else if (e.event === 'window_session') {
        epoch.current++
        setWindowSession(e.session)
        if (!e.session.unlocked) {
          initialUnlockAttempted.current = true
          setNewProjectOpen(false)
        }
      }
      else if (e.event === 'agent') {
        if (e.state === 'up') {
          setAgentDown(null)
          void refresh()
        } else setWindowSession(null)
      }
    })
    let live = true
    void (async () => {
      const r = await bridge.call({ call: 'ready' })
      if (!live) return
      setVault(r.ok && typeof r.vault === 'string' && r.vault !== '' ? r.vault : null)
      setPendingSel(r.ok && r.selection !== undefined ? r.selection : { kind: 'last' })
      setReadyDone(true)
      await refresh()
    })()
    return () => {
      live = false
      off()
    }
  }, [bridge, refresh])

  // Polls only while the window is visible (the agent then never idles out under an open window); refreshes at once
  // when it becomes visible again.
  useEffect(() => {
    if (pollMs <= 0) return
    const t = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (busyRef.current) return
      void refresh()
    }, pollMs)
    const onVisible = (): void => { if (document.visibilityState === 'visible' && !busyRef.current) void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [pollMs, refresh])

  useEffect(() => {
    if (view.kind === 'sessions') void refresh()
  }, [view.kind, refresh])

  // ---------------------------------------------------------------------------------------------- operations

  const dismissUpdate = useCallback((version: string) => {
    setUpdateVersion(current => current === version ? null : current)
  }, [])
  const installUpdate = useCallback(async (version: string) => {
    const reply = await bridge.call({ call: 'install_update', version })
    if (reply.ok) dismissUpdate(version)
    else setNotice(errorNotice(reply))
  }, [bridge, dismissUpdate])

  /** One operation at a time; every reply is followed by a refresh. */
  const act = useCallback(async (call: BridgeCall): Promise<BridgeReply | null> => {
    if (busyRef.current) return null
    busyRef.current = true
    setBusy(true)
    setNotice(null)
    epoch.current++
    try {
      const r = await bridge.call(call)
      if (!r.ok) {
        const n = errorNotice(r)
        if (n !== null) setNotice(n)
      }
      return r
    } finally {
      busyRef.current = false
      setBusy(false)
      setWaiting(false)
      void refresh()
    }
  }, [bridge, refresh])

  const unlockWindow = useCallback(async (): Promise<void> => {
    const mine = epoch.current + 1
    const reply = await act({ call: 'window_session', action: 'unlock' })
    if (mine === epoch.current && reply?.ok && reply.session !== undefined) setWindowSession(reply.session)
  }, [act])

  useEffect(() => {
    if (!loaded || status?.vaultFormat !== 2 || !windowSession) return
    // The page prompts once on launch. The Electron host handles the return from an idle lock.
    if (windowSession.unlocked) initialUnlockAttempted.current = true
    else if (windowSession.available && !initialUnlockAttempted.current && !busyRef.current) {
      initialUnlockAttempted.current = true
      void unlockWindow()
    }
  }, [loaded, status?.vaultFormat, windowSession, unlockWindow])

  /** Apply successful changes directly; only failed operations produce a notification. */
  const absorb = useCallback((res: WindowResponse | undefined): void => {
    if (res === undefined) return
    if (res.type === 'project') {
      const p = res.project
      setProjects(cur => (cur === null ? [p] : cur.some(x => x.id === p.id) ? cur.map(x => (x.id === p.id ? p : x)) : [...cur, p]))
    }
  }, [])

  const actions: Actions = useMemo(() => ({
    async reveal(projectId, env, name) {
      const mine = epoch.current + 1
      const r = await act({ call: 'reveal', projectId, env, name })
      try {
        if (mine !== epoch.current || r === null || !r.ok || typeof r.revealedValue !== 'string'
          || viewRef.current.kind !== 'project' || viewRef.current.id !== projectId) return null
        return { value: r.revealedValue, hidesInSeconds: Math.min(r.hidesInSeconds ?? 5, 5) }
      } finally {
        if (r?.ok && r.revealedValue !== undefined) r.revealedValue = ''
      }
    },
    async copy(projectId, env, name) {
      const reply = await act({ call: 'copy', projectId, env, name })
      return reply === null || 'cancelled' in reply ? null : reply.ok
    },
    async copyName(name) {
      // Name metadata needs no vault operation or busy overlay; feedback stays beside the name.
      const reply = await bridge.call({ call: 'copy_name', name })
      if (!reply.ok) {
        const notice = errorNotice(reply)
        if (notice !== null) setNotice(notice)
      }
      return reply.ok
    },
    async saveValue({ projectId, env, name, value }) {
      const project = projectId !== null
        ? { id: projectId }
        : draft !== null ? { create: { name: draft.name, scopes: [draft.scope] } } : null
      if (project === null) return false
      const r = await act({ call: 'set_value', project, env, name, kind: 'value', replace: false, value })
      if (r === null || !r.ok) return false
      const res = r.response
      absorb(res)
      if (res?.type === 'project') {
        const id = res.project.id
        setTabs(cur => ({ ...cur, [id]: env }))
        if (projectId === null) {
          setDraft(null)
          select({ kind: 'project', id })
        }
      }
      return true
    },
    async revealEditValue(projectId, env, name) {
      const mine = epoch.current + 1
      const r = await act({ call: 'reveal_edit_value', projectId, env, name })
      try {
        if (mine !== epoch.current || r === null || !r.ok || typeof r.editValue !== 'string'
          || viewRef.current.kind !== 'project' || viewRef.current.id !== projectId) return null
        return r.editValue
      } finally {
        if (r?.ok && r.editValue !== undefined) r.editValue = ''
      }
    },
    async editEntry(entry) {
      const mine = epoch.current + 1
      const r = await act({ call: 'edit_entry', ...entry })
      if (mine !== epoch.current || r === null || !r.ok || r.response?.type !== 'project') return false
      absorb(r.response)
      setTabs(cur => ({ ...cur, [entry.projectId]: entry.toEnv ?? entry.env }))
      return true
    },
    async request(body) {
      const r = await act({ call: 'request', body })
      if (r === null || !r.ok) return null
      absorb(r.response)
      return r.response ?? null
    },
    async chooseImportFile(projectId) {
      const mine = epoch.current + 1
      const r = await act({ call: 'choose_import_file', projectId })
      if (mine !== epoch.current || r === null || !r.ok || r.importFile === undefined
        || viewRef.current.kind !== 'project' || viewRef.current.id !== projectId) return null
      try {
        return { name: r.importFile.name, entries: parseImportFile(r.importFile.text, r.importFile.name) }
      } catch (error) {
        setNotice({ text: error instanceof SecretsError ? error.message : 'This file could not be imported.', hints: [] })
        return null
      } finally {
        r.importFile.text = ''
      }
    },
    async installAgentSkill(projectId) {
      const reply = await act({ call: 'install_agent_skill', projectId })
      return reply?.ok && reply.response?.type === 'skill_installed' ? reply.response : null
    },
    async importValues(projectId, env, entries) {
      const mine = epoch.current + 1
      const r = await act({ call: 'import_values', projectId, env, entries })
      if (mine !== epoch.current || r === null || !r.ok || r.response?.type !== 'project') return false
      absorb(r.response)
      setTabs(cur => ({ ...cur, [projectId]: env }))
      return true
    },
    async chooseFolder() {
      const r = await act({ call: 'choose_folder' })
      if (r === null || !r.ok || r.response?.type !== 'dir') return null
      return r.response
    },
  }), [act, absorb, bridge, draft, select, viewRef])

  // ---------------------------------------------------------------------------------------------- what to show

  const list = projects ?? []
  const sessionCount = (status?.grants.length ?? 0) + (status?.tokens.length ?? 0)

  let main: React.JSX.Element
  if (!loaded) {
    main = <Starting />
  } else if (agentDown !== null && status === null) {
    main = <AgentDown notice={agentDown} />
  } else if (status !== null && !status.vaultExists) {
    main = (
      <SetupScreen
        busy={busy}
        vault={vault}
        onSetup={async () => {
          await act({ call: 'setup' })
        }}
      />
    )

  } else if (windowSession === null) {
    main = agentDown !== null ? <AgentDown notice={agentDown} /> : <Starting />
  } else if (!windowSession.unlocked) {
    main = <LockedScreen busy={busy} available={windowSession.available} reason={windowSession.reason} vault={vault}
      onUnlock={() => { initialUnlockAttempted.current = true; void unlockWindow() }} onRetry={() => { void refresh() }} />
  } else if (view.kind === 'sessions') {
    main = (
      <Sessions
        grants={sessions?.grants ?? status?.grants ?? []}
        tokens={sessions?.tokens ?? status?.tokens ?? []}
        now={now()}
        busy={busy}
        onRevoke={id => { void actions.request({ type: 'grant_revoke', id }) }}
        onLock={async () => (await actions.request({ type: 'lock' })) !== null}
      />
    )
  } else {
    let pane: PaneProject | null = null
    if (view.kind === 'draft' && draft !== null) {
      pane = { key: draftKey(draft), id: null, name: draft.name, scopes: [draft.scope], environments: [{ name: 'prod' }], default_env: null, entries: [] }
    } else if (view.kind === 'project') {
      const p = list.find(x => x.id === view.id)
      if (p !== undefined) pane = { key: p.id, id: p.id, name: p.name, scopes: p.scopes, environments: p.environments, default_env: p.default_env, entries: p.entries }
    }
    main = pane === null
      ? <EmptyVault onNew={() => setNewProjectOpen(true)} />
      : (
        <ProjectPane
          key={pane.key}
          project={pane}
          projects={list}
          tab={tabs[pane.key] ?? null}
          busy={busy}
          actions={actions}
          onTab={(env) => setTabs(cur => ({ ...cur, [pane.key]: env }))}
          onRenameDraft={(name) => setDraft(d => (d === null ? d : { ...d, name }))}
          onDiscardDraft={() => {
            setDraft(null)
            setView(list[0] !== undefined ? { kind: 'project', id: list[0].id } : { kind: 'none' })
          }}
          onCreated={(id, env) => {
            if (pane.id === null) setDraft(null)
            if (env !== undefined) setTabs(cur => ({ ...cur, [id]: env }))
            select({ kind: 'project', id })
          }}
          onDraftForm={setDraftForm}
        />
      )
  }

  const showChrome = loaded && status !== null && status.vaultExists && status.vaultFormat === 2 && windowSession?.unlocked === true
  return (
    <TooltipProvider delayDuration={450} skipDelayDuration={150}>
    <FeedbackProvider notice={notice} onDismiss={() => setNotice(null)}>
    <div className={`app${showChrome ? '' : ' bare'}`} data-testid="app" aria-busy={busy}>
      {showChrome && (
        <Sidebar
          projects={list}
          draft={draft}
          view={view}
          sessionCount={sessionCount}
          onSelect={(id) => select({ kind: 'project', id })}
          onDraft={() => setView({ kind: 'draft' })}
          onNew={() => setNewProjectOpen(true)}
          onSessions={() => setView({ kind: 'sessions' })}
        />
      )}
      <main className="main" data-view={view.kind}>
        {agentDown !== null && showChrome && <AgentDown notice={agentDown} inline />}
        {main}
        <AppNotice updateVersion={waiting || busy ? null : updateVersion} onInstall={installUpdate} onDismissUpdate={dismissUpdate} />
      </main>
      {showChrome && newProjectOpen && (
        <NewProject
          projects={list}
          busy={busy}
          actions={actions}
          onCancel={() => setNewProjectOpen(false)}
          onCreated={(id) => {
            setTabs(cur => ({ ...cur, [id]: 'prod' }))
            select({ kind: 'project', id })
            setNewProjectOpen(false)
          }}
        />
      )}
      {waiting && <ApprovalOverlay />}
      {vault !== null && <VaultBadge vault={vault} />}
    </div>
    </FeedbackProvider>
    </TooltipProvider>
  )
}

function EmptyVault({ onNew }: { onNew: () => void }): React.JSX.Element {
  const cli = typeof location !== 'undefined' && location.hostname === '127.0.0.1' ? 'npm run dev:cli --' : 'locket'
  return (
    <section className="empty-state" data-testid="empty-vault">
      <div className="empty-illustration" aria-hidden="true"><FolderPlus /></div>
      <h2>No projects yet</h2>
      <p>Create a project to organise your secrets by environment.</p>
      <Button type="button" onClick={e => { e.currentTarget.focus(); onNew() }} aria-haspopup="dialog"><Plus aria-hidden="true" />New project</Button>
      <div className="empty-cli"><Terminal aria-hidden="true" /><span>Or add your first secret from a terminal:<code>{cli} add NAME --env dev</code></span></div>
    </section>
  )
}
