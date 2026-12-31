/** A masked secret field, with optional native approval before revealing an existing value. */
import { useEffect, useRef, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { MAX_VALUE_BYTES } from '../../types.js'
import { plainInput, Tip } from './Parts.js'

export function secretValueProblem(value: string): string | null {
  if (value.length === 0) return 'Enter a value'
  if (new TextEncoder().encode(value).length > MAX_VALUE_BYTES) return 'The value is larger than 1 MiB.'
  return null
}

// Mask revealed values for the whole dialog exit, including multiline drafts.
const secretControl = 'ui-pr-[30px] group-data-[state=closed]/dialog:[-webkit-text-security:disc]'

export function PasswordTextarea({ shown, ...props }: ComponentProps<typeof Textarea> & { shown: boolean }) {
  return <Textarea {...plainInput} autoComplete="off" rows={2} {...props}
    className={cn(secretControl, 'ui-min-h-12', !shown && '[-webkit-text-security:disc]', props.className)} />
}

export function PasswordControl({ shown, disabled, onToggle, children }: {
  shown: boolean
  disabled?: boolean
  onToggle: () => void
  children: ReactNode
}) {
  const label = shown ? 'Hide value' : 'Show value'
  return <div className="ui-relative ui-w-full">
    {children}
    <Tip content={label}><Button type="button" variant="ghost" size="icon"
      className="ui-absolute ui-right-0 ui-top-0 ui-text-muted-foreground hover:ui-bg-transparent hover:ui-text-foreground"
      disabled={disabled} aria-label={label} aria-pressed={shown}
      onMouseDown={event => event.preventDefault()} onClick={onToggle}>
      {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
    </Button></Tip>
  </div>
}

export function PasswordInput({ onReveal, onValueChange, ...props }: Omit<ComponentProps<typeof Input>, 'type'> & {
  /** Existing secrets require fresh native approval before the field becomes visible. */
  onReveal?: () => Promise<boolean>
  /** Enables editing and pasting multiline values without stripping line breaks. */
  onValueChange?: (value: string) => void
}): React.JSX.Element {
  const [shown, setShown] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const mounted = useRef(true)
  const [pastedMultiline, setPastedMultiline] = useState(false)
  const multiline = onValueChange !== undefined && (pastedMultiline || /[\r\n]/.test(String(props.value ?? '')))
  useEffect(() => {
    mounted.current = true
    const hide = (): void => setShown(false)
    const visibility = (): void => { if (document.visibilityState === 'hidden') hide() }
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', visibility)
    return () => { mounted.current = false; window.removeEventListener('blur', hide); document.removeEventListener('visibilitychange', visibility) }
  }, [])
  const toggle = async (): Promise<void> => {
    if (shown) { setShown(false); return }
    if (onReveal === undefined) { setShown(true); return }
    setRevealing(true)
    try {
      if (await onReveal() && mounted.current && document.visibilityState !== 'hidden') setShown(true)
    } finally { if (mounted.current) setRevealing(false) }
  }
  return <PasswordControl shown={shown} disabled={props.disabled || revealing} onToggle={toggle}>
    {multiline ? <PasswordTextarea shown={shown} id={props.id} value={props.value} disabled={props.disabled} placeholder={props.placeholder}
      aria-label={props['aria-label']} aria-invalid={props['aria-invalid']} aria-describedby={props['aria-describedby']}
      onChange={event => { setPastedMultiline(true); onValueChange?.(event.target.value) }} />
      : <Input {...plainInput} {...props} className={cn(secretControl, props.className)} type={shown ? 'text' : 'password'} autoComplete="new-password"
        onChange={event => { props.onChange?.(event); onValueChange?.(event.target.value) }}
        onPaste={event => {
          if (onValueChange !== undefined) {
            const pasted = event.clipboardData.getData('text/plain')
            if (/[\r\n]/.test(pasted)) {
              event.preventDefault()
              const value = String(props.value ?? '')
              const start = event.currentTarget.selectionStart ?? value.length
              const end = event.currentTarget.selectionEnd ?? value.length
              setPastedMultiline(true)
              onValueChange(value.slice(0, start) + pasted + value.slice(end))
              return
            }
          }
          props.onPaste?.(event)
        }} />}
  </PasswordControl>
}
