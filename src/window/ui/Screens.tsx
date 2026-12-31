/** Whole-window screens: starting, setup (no vault), the agent being down; and the badge naming a separate vault. */
import type { Notice } from './Parts.js'
import { separateVault } from '../../app/contracts.js'
import { Button } from '@/components/ui/button'
import { Fingerprint, LockKeyhole, WifiOff } from 'lucide-react'

export function Starting(): React.JSX.Element {
  return <section className="center" data-testid="starting"><div className="loading-state" role="status"><div className="spinner" aria-hidden="true" /><span>Opening your vault…</span></div></section>
}

/**
 * A vault other than the account's default one, named in the title-bar band above every screen and dialog. It takes
 * no clicks: the band drags the window.
 */
export function VaultBadge({ vault }: { vault: string }): React.JSX.Element {
  return <div className="vault-badge" role="note" data-testid="vault-badge">{separateVault(vault)}</div>
}

/** The unlock and setup screens' line for a vault other than the default one. */
function VaultNote({ vault, verb }: { vault: string; verb: string }): React.JSX.Element {
  return <p className="hero-description" data-testid="vault-note">{verb} the separate vault at <code className="ui-break-all">{vault}</code>, not your default vault.</p>
}

export function LockedScreen({ busy, available, reason, vault = null, onUnlock, onRetry }: {
  busy: boolean
  available: boolean
  reason?: string
  vault?: string | null
  onUnlock: () => void
  onRetry: () => void
}): React.JSX.Element {
  return <section className="center" data-testid="window-locked">
    <div className="hero">
      <div className="hero-icon"><LockKeyhole aria-hidden="true" /></div>
      <h1>{available ? 'Unlock Locket' : 'Unable to unlock'}</h1>
      {vault !== null && <VaultNote vault={vault} verb="This unlocks" />}
      {!available && <p className="hero-description">{reason ?? 'This app could not be verified. Restart it after rebuilding or reinstalling Locket.'}</p>}
      <Button type="button" disabled={busy} onClick={available ? onUnlock : onRetry} data-testid="window-unlock">
        {available && <Fingerprint aria-hidden="true" />}{busy ? 'Authenticating…' : available ? 'Unlock' : 'Try again'}
      </Button>
    </div>
  </section>
}

export function SetupScreen({ busy, vault = null, onSetup }: { busy: boolean; vault?: string | null; onSetup: () => void }): React.JSX.Element {
  return (
    <section className="center" data-testid="setup">
      <div className="hero setup-hero">
        <h1>Set up your vault</h1>
        {vault !== null && <VaultNote vault={vault} verb="This creates" />}
        <Button type="button" disabled={busy} onClick={onSetup} data-testid="setup-start">Choose a passphrase…</Button>
        <p className="hero-footnote">Keep your passphrase safe. You’ll need it if Touch ID is unavailable.</p>
      </div>
    </section>
  )
}

export function AgentDown({ notice, inline }: { notice: Notice; inline?: boolean }): React.JSX.Element {
  const terminal = notice.hints.includes('locket window')
  const body = (
    <>
      <div className="agent-down-title">{terminal ? 'Start the vault service' : 'Reconnecting to your vault'}</div>
      <div className="muted">
        {terminal ? <>Start it once from a terminal: <code>locket window</code></> : notice.text}
      </div>
      {!terminal && notice.hints.map(h => <div key={h} className="hint"><code>{h.split('  # ')[0]}</code></div>)}
      <div className="muted small">We’ll reconnect automatically when it’s available.</div>
    </>
  )
  if (inline) return <div className="banner connection-banner" role="status" data-testid="agent-down"><WifiOff size={18} aria-hidden="true" /><div>{body}</div></div>
  return <section className="center" data-testid="agent-down"><div className="hero">{body}</div></section>
}
