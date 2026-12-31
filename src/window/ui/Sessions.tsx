/**
 * Sessions: the live user grants (kind, project, environment, names, expiry, requester, bound to: the session they
 * cover, with the root's path) and agent tokens (agent, label as "calls itself", project, environment, names, expiry
 * or "until NAME (PID) exits", bound to, with the root's path), each with Revoke, plus Lock.
 */
import { useState } from 'react'
import type { GrantView, TokenView } from '../../protocol.js'
import { grantExpiry, namesText, plural, tokenExpiry } from './format.js'
import { Confirm } from './Parts.js'
import { LockKeyhole } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'

export function Sessions({ grants, tokens, now, busy, onRevoke, onLock }: {
  grants: GrantView[]
  tokens: TokenView[]
  now: number
  busy: boolean
  onRevoke: (id: string) => void
  onLock: () => Promise<boolean>
}): React.JSX.Element {
  const [confirmLock, setConfirmLock] = useState(false)
  const total = grants.length + tokens.length
  return (
    <section className="pane sessions-page" data-testid="sessions">
      <header className="pane-head page-heading">
        <div className="title-row">
          <h1>Sessions</h1>
          <Button type="button" variant="outline" disabled={busy} onClick={e => { e.currentTarget.focus(); setConfirmLock(true) }} data-testid="lock"><LockKeyhole size={15} aria-hidden="true" /> Lock</Button>
        </div>
        <p className="page-description">{total > 0 ? `${total} active ${total === 1 ? 'session' : 'sessions'}.` : 'No active sessions.'} Access ends when your screen locks.</p>
      </header>

      <div className="section-header"><div className="row-actions"><h2 className="section-title">Remembered approvals</h2><Badge variant="secondary">{grants.length}</Badge></div></div>
      {grants.length === 0 ? <div className="session-empty"><p>No remembered approvals.</p></div> : (
        <ul className="cards" data-testid="grants">
          {grants.map(g => (
            <li key={g.id} className="card session" data-grant={g.id}>
              <div className="session-main">
                <div className="session-title">
                  <span>{g.project.name} <span className="muted">[{g.env}]</span></span>
                  <Badge variant="secondary">{g.kind === 'run' ? 'Run commands' : 'Make changes'}</Badge>
                </div>
                <div className="session-line mono">{namesText(g.names)}</div>
                <div className="session-line session-meta muted">{grantExpiry(g, now)} · approved from {g.requester}</div>
                {g.root !== undefined && (
                  <details className="session-details"><summary>Access details</summary>
                    <div className="session-line muted">bound to {g.root.name} ({g.root.pid}){g.root.path !== null ? ` ${g.root.path}` : ''}</div>
                    <div className="session-line muted small">Covers commands started from that session only. Other terminal tabs and detached processes are asked again.</div>
                  </details>
                )}
              </div>
              <Button type="button" variant="destructive-outline" disabled={busy}
                aria-label={`Revoke ${g.kind} approval for ${g.project.name} [${g.env}]`}
                onClick={() => onRevoke(g.id)}>Revoke</Button>
            </li>
          ))}
        </ul>
      )}

      <div className="section-header"><div className="row-actions"><h2 className="section-title">Agent tokens</h2><Badge variant="secondary">{tokens.length}</Badge></div></div>
      {tokens.length === 0 ? <div className="session-empty"><p>No active agent tokens. An agent can request access with <code>locket request</code>.</p></div> : (
        <ul className="cards" data-testid="tokens">
          {tokens.map(t => (
            <li key={t.id} className="card session" data-token={t.id}>
              <div className="session-main">
                <div className="session-title">
                  <span>{t.agent ?? 'no agent'}</span>
                </div>
                {t.label !== null && <div className="session-line muted">calls itself “{t.label}”</div>}
                <div className="session-line">{t.project.name} <span className="muted">[{t.env}]</span> · <span className="mono">{t.names.join(', ')}</span>
                  {t.requested.length > t.names.length && <span className="muted"> (asked for {plural(t.requested.length, 'name')})</span>}
                </div>
                <div className="session-line session-meta muted">{tokenExpiry(t, now)}</div>
                <details className="session-details"><summary>Access details</summary>
                  <div className="session-line muted">bound to {t.root.name} ({t.root.pid}){t.root.path !== null ? ` ${t.root.path}` : ''}</div>
                  <div className="session-line muted small">Can run commands with these secrets. Cannot reveal, copy, export or change them.</div>
                </details>
              </div>
              <Button type="button" variant="destructive-outline" disabled={busy}
                aria-label={`Revoke token for ${t.agent ?? t.root.name}, ${t.project.name} [${t.env}]`}
                onClick={() => onRevoke(t.id)}>Revoke</Button>
            </li>
          ))}
        </ul>
      )}

      {confirmLock && (
        <Confirm title="Lock now?" action="Lock" danger
          body={<p>Lock the vault and end active access?{total > 0 ? ` This also ends ${plural(total, 'approval or token', 'approvals and tokens')}.` : ''}</p>}
          onCancel={() => setConfirmLock(false)}
          onConfirm={async () => { if (await onLock()) setConfirmLock(false) }} />
      )}
    </section>
  )
}
