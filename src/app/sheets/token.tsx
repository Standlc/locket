import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { durations, validAnswer } from './token-model.js'
import type { TokenPanelHost, TokenPresentation } from './token-model.js'

declare global {
  interface Window { tokenPanel?: TokenPanelHost }
}

export function TokenForm({ model, host }: { model: TokenPresentation; host: TokenPanelHost }) {
  const [checked, setChecked] = useState(() => model.names.map(() => true))
  const [duration, setDuration] = useState(model.duration)
  const [amount, setAmount] = useState(model.amount)
  const [unit, setUnit] = useState(model.unit)
  const answer = { selected: checked.flatMap((on, i) => on ? [i] : []), duration, amount, unit }
  const valid = validAnswer(answer, model.names.length)
  return <form className="sheet ui-flex ui-flex-col ui-gap-3 ui-p-5 ui-break-words" onSubmit={e => {
    e.preventDefault()
    if (valid) host.submit(answer)
  }}>
    <h1 className="sheet-title ui-m-0 ui-text-base ui-font-semibold">{model.title}</h1>
    {model.noAgent && <p className="ui-m-0">{model.noAgent}</p>}
    {model.label && <p className="muted ui-m-0">{model.label}</p>}
    <div className="ui-grid ui-gap-1">
      <p className="ui-m-0 ui-font-mono ui-text-xs">{model.chain}</p>
      <p className="ui-m-0">{model.bound}</p>
      {model.rootPath && <p className="muted ui-m-0 ui-font-mono ui-text-xs">{model.rootPath}</p>}
    </div>
    <fieldset className="ui-min-w-0 ui-m-0 ui-border-0 ui-border-t ui-border-solid ui-border-border ui-p-0">
      <legend className="ui-font-semibold">{model.place}</legend>
      {model.cwd && <p className="muted ui-my-1">{model.cwd}</p>}
      <div className="ui-max-h-44 ui-overflow-y-auto ui-py-1">
        {model.names.map((name, i) => <label key={i} className="ui-flex ui-items-center ui-gap-2 ui-py-0.5 ui-font-mono">
          <input type="checkbox" checked={checked[i]} onChange={e => {
            const on = e.currentTarget.checked
            setChecked(current => current.map((v, j) => i === j ? on : v))
          }} />{name}
        </label>)}
      </div>
    </fieldset>
    <div className="ui-flex ui-items-center ui-gap-2">
      <label htmlFor="token-duration">Duration</label>
      <select id="token-duration" value={duration} onChange={e => setDuration(e.target.value)}>
        {durations.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
    {duration === 'custom' && <div className="ui-flex ui-items-center ui-gap-2">
      <Input className="ui-w-20" aria-label="Custom duration" inputMode="numeric" maxLength={6}
        value={amount} onChange={e => setAmount(e.target.value)} />
      <select aria-label="Duration unit" value={unit} onChange={e => setUnit(e.target.value)}>
        {['minutes', 'hours', 'days'].map(u => <option key={u}>{u}</option>)}
      </select>
      <span className="muted">Up to 30 days</span>
    </div>}
    <p className="muted ui-m-0">{model.footer}</p>
    <div className="ui-flex ui-justify-end ui-gap-2">
      <Button type="button" variant="ghost-muted" onClick={() => host.cancel()}>Deny</Button>
      <Button type="submit" autoFocus disabled={!valid}>Allow</Button>
    </div>
  </form>
}

function Panel({ host }: { host: TokenPanelHost }) {
  const [model, setModel] = useState<TokenPresentation | null>(null)
  useEffect(() => { host.ask().then(setModel, host.cancel) }, [host])
  return model && <TokenForm model={model} host={host} />
}

const host = window.tokenPanel
const root = document.getElementById('root')
if (host && root) createRoot(root).render(<Panel host={host} />)
