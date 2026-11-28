import type { ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export function ConsentHeading({ title, project, env, children }: {
  title: string; project?: string; env?: string; children?: ReactNode
}) {
  return <header className="ui-grid ui-gap-1.5">
    <h1 className="sheet-title ui-text-base ui-font-semibold ui-leading-5 ui-tracking-tight">{title}</h1>
    {(project || env) && <ConsentScope label="Run with secrets" project={project} env={env} />}
    {children}
  </header>
}

export function ConsentScope({ label, project, env }: { label: string; project?: string; env?: string }) {
  return <div className="ui-flex ui-flex-wrap ui-items-center ui-gap-x-1.5 ui-gap-y-1">
    <span className="muted ui-min-w-0">{label}{project && <> from <strong className="ui-text-foreground">{project}</strong></>}</span>
    {env && <Badge variant="secondary" className="ui-h-auto ui-min-h-5 ui-max-w-full ui-rounded-full ui-px-2">
      <span className="sr-only">Environment </span><span className="ui-min-w-0">{env}</span>
    </Badge>}
  </div>
}

interface DurationFields {
  duration: string
  amount: string
  unit: string
}

export function ConsentDuration({ value, onChange, options, units, limit }: {
  value: DurationFields; onChange(value: DurationFields): void
  options: ReadonlyArray<readonly [string, string]>; units: string[]; limit: string
}) {
  return <div className="ui-grid ui-gap-2">
    <div className="ui-flex ui-items-center ui-justify-between ui-gap-2">
      <label className="ui-font-medium" htmlFor="panel-duration">Duration</label>
      <select id="panel-duration" value={value.duration} onChange={e => onChange({ ...value, duration: e.target.value })}>
        {options.map(([raw, label]) => <option key={raw} value={raw}>{label}</option>)}
      </select>
    </div>
    {value.duration === 'custom' && <div className="ui-flex ui-flex-wrap ui-items-center ui-justify-end ui-gap-2">
      <Input className="ui-w-16" aria-label="Custom duration" aria-describedby="duration-limit" inputMode="numeric" maxLength={6}
        value={value.amount} onChange={e => onChange({ ...value, amount: e.target.value })} />
      <select aria-label="Duration unit" value={value.unit} onChange={e => onChange({ ...value, unit: e.target.value })}>
        {units.map(u => <option key={u}>{u}</option>)}
      </select>
      <span id="duration-limit" className="muted">{limit}</span>
    </div>}
  </div>
}

export function ConsentFooter({ approve, valid, onDeny, children }: {
  approve: string; valid: boolean; onDeny(): void; children?: ReactNode
}) {
  return <footer className={cn('ui-flex ui-flex-wrap ui-items-center ui-gap-3',
    children && 'ui-pt-3 ui-border-0 ui-border-t ui-border-solid ui-border-border')}>
    {children && <details className="session-details ui-min-w-0 ui-flex-1 open:ui-basis-full">
      <summary>Request details</summary>
      {children}
    </details>}
    <div className="modal-actions ui-ml-auto">
      <Button type="button" variant="ghost-muted" onClick={onDeny}>Deny</Button>
      <Button type="submit" autoFocus disabled={!valid}>{approve}</Button>
    </div>
  </footer>
}
