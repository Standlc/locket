import { useRef, useState, type ButtonHTMLAttributes } from 'react'
import { Check, Copy } from 'lucide-react'
import { cn } from '@/lib/utils'

export function CopyButton({ onCopy, children, className, disabled, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onCopy'> & {
  onCopy: () => Promise<boolean | null>
}): React.JSX.Element {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied'>('idle')
  const copying = useRef(false)

  const copy = async (): Promise<void> => {
    if (copying.current) return
    copying.current = true
    setStatus('copying')
    try {
      const copied = await onCopy()
      setStatus(copied ? 'copied' : 'idle')
    } catch {
      setStatus('idle')
    } finally {
      copying.current = false
    }
  }

  const reset = (): void => {
    // Native authentication can temporarily move focus while a value copy is pending.
    if (!copying.current) setStatus('idle')
  }

  return <button {...props} type="button" className={cn('entry-copy-control', className)} disabled={disabled && status !== 'copying'}
    onClick={() => void copy()} onPointerLeave={reset} onBlur={reset}>
    {children}
    <span className="entry-copy-icon" aria-hidden="true">{status === 'copied' ? <Check /> : <Copy />}</span>
    {status === 'copied' && <span aria-live="polite" className="sr-only">Copied</span>}
  </button>
}
