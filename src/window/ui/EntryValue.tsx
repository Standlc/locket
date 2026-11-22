import { useCallback, useEffect, useRef, useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import type { EntrySummary } from '../../protocol.js'
import type { Actions } from './App.js'
import { Button } from '@/components/ui/button'
import { CopyButton } from './CopyButton.js'
import { Tip } from './Parts.js'

export function EntryValue({ projectId, entry, busy, actions }: {
  projectId: string
  entry: EntrySummary
  busy: boolean
  actions: Actions
}): React.JSX.Element {
  const [revealed, setRevealed] = useState<Awaited<ReturnType<Actions['reveal']>>>(null)
  const generation = useRef(0)
  const hide = useCallback((): void => { generation.current++; setRevealed(null) }, [])

  useEffect(() => {
    const visibility = (): void => { if (document.visibilityState === 'hidden') hide() }
    const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') hide() }
    document.addEventListener('visibilitychange', visibility)
    document.addEventListener('keydown', escape)
    return () => {
      generation.current++ // Discard approval replies for a row that has gone away or changed.
      document.removeEventListener('visibilitychange', visibility)
      document.removeEventListener('keydown', escape)
    }
  }, [hide])

  useEffect(() => {
    if (revealed === null) return
    const timer = setTimeout(hide, revealed.hidesInSeconds * 1000)
    // Register only after revealing: native authentication itself temporarily takes focus.
    window.addEventListener('blur', hide)
    return () => { clearTimeout(timer); window.removeEventListener('blur', hide) }
  }, [revealed, hide])

  const toggle = async (): Promise<void> => {
    if (revealed !== null) { hide(); return }
    if (busy) return
    const mine = ++generation.current
    const result = await actions.reveal(projectId, entry.env, entry.name)
    if (mine === generation.current) setRevealed(result)
  }

  return <div className="entry-value" data-revealed={revealed !== null || undefined}>
    <Tip content={revealed === null ? 'Reveal value' : 'Hide value'}>
      <Button type="button" variant="ghost" size="icon" className="entry-reveal hover:ui-bg-transparent" disabled={busy && revealed === null}
        data-reveal={entry.name} aria-label={`${revealed === null ? 'Reveal' : 'Hide'} ${entry.name}`} aria-pressed={revealed !== null}
        onClick={() => void toggle()}>{revealed === null ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}</Button>
    </Tip>
    <CopyButton className="entry-copy" disabled={busy} data-copy={entry.name} aria-label={`Copy ${entry.name}`}
      onCopy={() => { hide(); return actions.copy(projectId, entry.env, entry.name) }}>
      {revealed !== null ? <span className="entry-revealed-value mono" data-revealed-value={entry.name}>
        {revealed.value}
      </span> : <span className="entry-copy-mask" aria-hidden="true">{Array.from({ length: 8 }, (_, i) => <span key={i}>•</span>)}</span>}
    </CopyButton>
  </div>
}
