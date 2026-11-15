// Spike UI: React 19 inside WKWebView. Talks to native only through window.lsBridge (installed by a WKUserScript at
// document start): call(msg) -> Promise (WKScriptMessageHandlerWithReply), onPush(fn) for native -> JS messages.
// Secret values never reach this code: reveal is drawn natively, copy goes native -> helper (see README).
import { StrictMode, useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { version as reactDomVersion } from 'react-dom'

const bridge = window.lsBridge

function App() {
  const [projects, setProjects] = useState([])
  const [sessions, setSessions] = useState(0)
  const [selected, setSelected] = useState(null)       // { project } | { create: { name, scope } }
  const [env, setEnv] = useState(null)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const [pushes, setPushes] = useState(0)

  // Native -> JS pushes (e.g. a second `secrets` invocation selected another project).
  useEffect(() => bridge.onPush(msg => {
    setPushes(n => n + 1)
    if (msg && msg.type === 'select') {
      if (typeof msg.project === 'string') { setSelected({ project: msg.project }); setEnv(null) }
      else if (msg.create) { setSelected({ create: msg.create }); setEnv(null) }
    }
  }), [])

  // Initial state: the selection native was started with, then the vault metadata from the daemon.
  useEffect(() => {
    let live = true
    ;(async () => {
      const ready = await bridge.call({ v: 1, op: 'ready' })
      if (live && ready.selection) setSelected(cur => cur ?? ready.selection)
      const res = await bridge.call({ v: 1, op: 'daemon', request: { type: 'list' } })
      if (!live) return
      if (res.ok && res.response.type === 'projects') {
        setProjects(res.response.projects)
        setSessions(res.response.sessions ?? 0)
        setSelected(cur => cur ?? (res.response.projects[0] ? { project: res.response.projects[0].name } : null))
        document.body.dataset.ready = 'true'
      } else {
        setStatus(`daemon: ${res.response?.type ?? 'unavailable'}`)
      }
    })().catch(e => setStatus(String(e && e.message || e)))
    return () => { live = false }
  }, [])

  const project = useMemo(() => projects.find(p => p.name === selected?.project) ?? null, [projects, selected])
  const envName = env ?? project?.defaultEnv ?? project?.envs[0]?.name ?? null
  const entries = project?.envs.find(e => e.name === envName)?.entries ?? []
  const shown = projects.filter(p => p.name.toLowerCase().includes(query.toLowerCase()))

  const reveal = useCallback(async (name, ev) => {
    const r = ev.currentTarget.getBoundingClientRect()
    setStatus(`Waiting for approval to reveal ${name}…`)
    try {
      const res = await bridge.call({ v: 1, op: 'reveal', project: project.name, env: envName, name,
                                      anchor: { x: r.x, y: r.y, width: r.width, height: r.height } })
      setStatus(res.ok ? `${name} is shown in a native popover (hides in ${res.hidesInSeconds} s)` : `Not revealed: ${res.reason}`)
    } catch (e) { setStatus(`Reveal failed: ${e.message}`) }
  }, [project, envName])

  // The value is typed into a native sheet (and the passphrase, if needed, into a native secure field): the page only
  // learns that the entry was saved.
  const addSecret = useCallback(async () => {
    setStatus('Enter the value in the sheet…')
    try {
      const res = await bridge.call({ v: 1, op: 'setValue', project: project.name, env: envName, name: 'NEW_SECRET' })
      setStatus(res.ok ? `Saved NEW_SECRET in ${envName} (${res.response.type})` : `Not saved: ${res.reason}`)
    } catch (e) { setStatus(`Save failed: ${e.message}`) }
  }, [project, envName])

  return (
    <div className="app">
      <aside className="side">
        <input className="search" type="search" placeholder="Search" value={query} onChange={e => setQuery(e.target.value)}
               spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off" />
        <div className="label">Projects</div>
        <ul className="projects">
          {selected?.create && (
            <li><button aria-current="true">Create project “{selected.create.name}”</button></li>
          )}
          {shown.map(p => (
            <li key={p.name}>
              <button aria-current={String(p.name === selected?.project)} onClick={() => { setSelected({ project: p.name }); setEnv(null) }}>{p.name}</button>
            </li>
          ))}
        </ul>
        <button className="ghost">+ New project</button>
        <div className="spacer" />
        <div className="sessions">Sessions ({sessions})</div>
      </aside>
      <main className="main" data-project={selected?.project ?? ''} data-pushes={pushes}>
        {selected?.create ? (
          <div className="head">
            <h1>Create project “{selected.create.name}”</h1>
            <div className="scope">{selected.create.scope}</div>
            <div className="banner">Nothing is created until you click Create.</div>
          </div>
        ) : project ? (
          <>
            <div className="head">
              <h1 data-testid="project-name">{project.name}</h1>
              <div className="scope">{project.scope.join('  ')}</div>
            </div>
            <div className="tabs" role="tablist">
              {project.envs.map(e => (
                <button key={e.name} role="tab" aria-selected={String(e.name === envName)} onClick={() => setEnv(e.name)}>{e.name}</button>
              ))}
              <button>+</button>
            </div>
            <ul className="entries">
              {entries.map(en => (
                <li key={en.name}>
                  <span className="name">{en.name}</span>
                  <span className="masked">••••••••••••</span>
                  <button className="btn" data-reveal={en.name} onClick={ev => reveal(en.name, ev)}>Reveal</button>
                  <button className="btn">Copy</button>
                </li>
              ))}
            </ul>
            <button className="btn add" onClick={addSecret}>+ Add secret</button>
          </>
        ) : (
          <div className="head"><h1>{selected?.project ?? 'No project'}</h1></div>
        )}
        <div className="status" data-testid="status">{status}</div>
      </main>
    </div>
  )
}

// No context menu, no drag and drop out of or into the page (native strips the menu too, see HardenedWebView).
for (const t of ['contextmenu', 'dragstart', 'dragover', 'drop']) document.addEventListener(t, e => e.preventDefault(), true)

document.body.dataset.react = reactDomVersion
createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>)
