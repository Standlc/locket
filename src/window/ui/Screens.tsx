/** Whole-window screens: starting, setup (no vault), the migration notice (format 1), the agent being down. */
import type { Notice } from './Parts.js'
import { Button } from '@/components/ui/button'
import { Fingerprint, LockKeyhole, WifiOff } from 'lucide-react'

export function Starting(): React.JSX.Element {
  return <section className="center" data-testid="starting"><div className="loading-state" role="status"><div className="spinner" aria-hidden="true" /><span>Opening your vault…</span></div></section>
}

export function LockedScreen({ busy, available, reason, onUnlock, onRetry }: {
  busy: boolean
  available: boolean
  reason?: string
  onUnlock: () => void
  onRetry: () => void
}): React.JSX.Element {
  return <section className="center" data-testid="window-locked">
    <div className="hero">
      <div className="hero-icon"><LockKeyhole aria-hidden="true" /></div>
      <h1>{available ? 'Unlock Load Secrets' : 'Unable to unlock'}</h1>
      {!available && <p className="hero-description">{reason ?? 'This app could not be verified. Restart it after rebuilding or reinstalling Load Secrets.'}</p>}
      <Button type="button" disabled={busy} onClick={available ? onUnlock : onRetry} data-testid="window-unlock">
        {available && <Fingerprint aria-hidden="true" />}{busy ? 'Authenticating…' : available ? 'Unlock' : 'Try again'}
      </Button>
    </div>
  </section>
}

export function SetupScreen({ busy, onSetup }: { busy: boolean; onSetup: () => void }): React.JSX.Element {
  return (
    <section className="center" data-testid="setup">
      <div className="hero setup-hero">
        <h1>Set up your vault</h1>
        <Button type="button" disabled={busy} onClick={onSetup} data-testid="setup-start">Choose a passphrase…</Button>
        <p className="hero-footnote">Keep your passphrase safe. You’ll need it if Touch ID is unavailable.</p>
      </div>
    </section>
  )
}

export function MigrationNotice(): React.JSX.Element {
  return (
    <section className="center" data-testid="migration">
      <div className="hero">
        <h1>Update your vault</h1>
        <p className="hero-description">Move your secrets into projects and environments. Run this command to review the changes and create a backup:</p>
        <div className="command-card"><pre className="command">secrets migrate</pre></div>
        <p className="hero-footnote">This window will update automatically when the migration finishes.</p>
      </div>
    </section>
  )
}

export function AgentDown({ notice, inline }: { notice: Notice; inline?: boolean }): React.JSX.Element {
  const terminal = notice.hints.includes('secrets window')
  const body = (
    <>
      <div className="agent-down-title">{terminal ? 'Start the vault service' : 'Reconnecting to your vault'}</div>
      <div className="muted">
        {terminal ? <>Start it once from a terminal: <code>secrets window</code></> : notice.text}
      </div>
      {!terminal && notice.hints.map(h => <div key={h} className="hint"><code>{h.split('  # ')[0]}</code></div>)}
      <div className="muted small">We’ll reconnect automatically when it’s available.</div>
    </>
  )
  if (inline) return <div className="banner connection-banner" role="status" data-testid="agent-down"><WifiOff size={18} aria-hidden="true" /><div>{body}</div></div>
  return <section className="center" data-testid="agent-down"><div className="hero">{body}</div></section>
}
