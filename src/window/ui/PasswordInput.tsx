/** A regular shadcn input for a new secret draft. Saved secrets still stay in the native reveal/copy path. */
import { useEffect, useState } from 'react'
import type { ComponentProps } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { MAX_VALUE_BYTES } from '../../types.js'
import { plainInput, Tip } from './Parts.js'

export function secretValueProblem(value: string): string | null {
  if (value.length === 0) return 'Enter a value'
  if (new TextEncoder().encode(value).length > MAX_VALUE_BYTES) return 'The value is larger than 1 MiB.'
  return null
}

export function PasswordInput(props: Omit<ComponentProps<typeof Input>, 'type'>): React.JSX.Element {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const hide = (): void => setShown(false)
    const visibility = (): void => { if (document.visibilityState === 'hidden') hide() }
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', visibility)
    return () => { window.removeEventListener('blur', hide); document.removeEventListener('visibilitychange', visibility) }
  }, [])
  const label = shown ? 'Hide value' : 'Show value'
  return <div className="password-input">
    <Input {...plainInput} {...props} type={shown ? 'text' : 'password'} autoComplete="new-password" />
    <Tip content={label}><Button type="button" variant="ghost" size="icon" className="password-toggle"
      disabled={props.disabled} aria-label={label} aria-pressed={shown}
      onMouseDown={event => event.preventDefault()} onClick={() => setShown(value => !value)}>
      {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
    </Button></Tip>
  </div>
}
