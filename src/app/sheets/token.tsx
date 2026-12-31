import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Checkbox } from '@/components/ui/checkbox'
import { FieldLegend, FieldSet } from '@/components/ui/field'
import { ConsentDuration, ConsentFooter, ConsentHeading, useInitialFocus, useReview } from './consent-form.js'
import { allShown, initialFocus, windowCue } from './review.js'
import { durations, validAnswer } from './token-model.js'
import type { TokenPanelHost, TokenPresentation } from './token-model.js'

declare global {
  interface Window { tokenPanel?: TokenPanelHost }
}

/**
 * Allow stays disabled until each region marked data-review (the title, the count of secrets and the duration) has
 * been on screen (review.ts), and while the answer is invalid.
 */
export function TokenForm({ model, host }: { model: TokenPresentation; host: TokenPanelHost }) {
  const [checked, setChecked] = useState(() => model.names.map(() => true))
  const [duration, setDuration] = useState({ duration: model.duration, amount: model.amount, unit: model.unit })
  const form = useRef<HTMLFormElement>(null)
  const allow = useRef<HTMLButtonElement>(null)
  const review = useReview(form)
  const answer = { selected: checked.flatMap((on, i) => on ? [i] : []), ...duration }
  const valid = validAnswer(answer, model.names.length) && allShown(review)
  useInitialFocus(initialFocus({ approvable: valid, review, command: null }), allow)
  return <form ref={form} className="sheet ui-flex ui-flex-col ui-gap-4 ui-px-5 ui-pt-5 ui-break-words" onSubmit={e => {
    e.preventDefault()
    if (valid) host.submit(answer)
  }}>
    <ConsentHeading title={model.title} project={model.project} env={model.env}>
      {model.noAgent && <p className="muted">{model.noAgent}</p>}
    </ConsentHeading>
    <FieldSet>
      <FieldLegend className="ui-w-full" data-review="count of secrets">
        <span className="ui-flex ui-items-baseline ui-justify-between ui-gap-2">
          Secrets <span className="muted ui-text-[11px] ui-font-normal">{answer.selected.length} of {model.names.length} selected</span>
        </span>
      </FieldLegend>
      <ul className="plain-list ui-max-h-40 ui-overflow-y-auto ui-rounded-lg ui-bg-[hsl(var(--ui-control-tint))] ui-p-1">
        {model.names.map((name, i) => <li key={i} className="ui-relative ui-flex ui-items-center ui-rounded hover:ui-bg-foreground/5">
          <Checkbox id={`token-secret-${i}`} className="ui-absolute ui-left-2" checked={checked[i]}
            onCheckedChange={on => setChecked(current => current.map((v, j) => i === j ? on === true : v))} />
          <label htmlFor={`token-secret-${i}`} className="mono ui-min-w-0 ui-flex-1 ui-py-1.5 ui-pl-8 ui-pr-2">{name}</label>
        </li>)}
      </ul>
    </FieldSet>
    <ConsentDuration value={duration} onChange={setDuration} options={durations} units={['minutes', 'hours', 'days']} limit="Up to 30 days" />
    <ConsentFooter approve="Allow" valid={valid} cue={windowCue(review)} approveRef={allow} className="ui-pb-5"
      onDeny={() => host.cancel()}>
      {model.label && <p className="session-line">{model.label}</p>}
      <p className="session-line">{model.bound}</p>
      <p className="session-line muted mono">{model.chain}</p>
      {model.rootPath && <p className="session-line muted mono">{model.rootPath}</p>}
      {model.cwd && <p className="session-line muted mono">{model.cwd}</p>}
      <p className="session-line muted">{model.footer}</p>
    </ConsentFooter>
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
