import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConsentFooter, ConsentHeading } from './consent-form.js'
import type { RunPanelHost, RunPresentation } from './run-model.js'

declare global {
  interface Window { runPanel?: RunPanelHost }
}

function RunForm({ model, host }: { model: RunPresentation; host: RunPanelHost }) {
  return <form className="sheet run-approval ui-break-words" onSubmit={e => {
    e.preventDefault()
    host.submit()
  }}>
    <div className="form ui-px-[22px] ui-pb-[18px] ui-pt-2">
      <ConsentHeading title={model.title} />
      {model.chain && <p className="muted">Requesting processes <span className="mono">{model.chain}</span></p>}
      {(model.command || model.cwd) && <section className="ui-grid ui-gap-2">
        {model.cwd && <p className="muted"><span className="sr-only">Working directory </span><code className="ui-bg-transparent ui-p-0">{model.cwd}</code></p>}
        {model.command && <pre aria-label="Command" className="command mono ui-max-h-48 ui-overflow-y-auto ui-min-w-0 ui-px-3 ui-py-2.5 ui-font-medium">{model.command}</pre>}
      </section>}
      {(model.project || model.env || model.names.length > 0) && <section className="ui-grid ui-gap-2">
        <p id="requested-secrets" className="muted">
          Requested secrets{model.project && <> from <strong className="ui-text-foreground">{model.project}</strong></>}{model.env && ` (${model.env})`}
        </p>
        {model.names.length > 0 && <ul aria-labelledby="requested-secrets" className="secrets-table entries ui-min-w-0 ui-max-h-40 ui-overflow-y-auto">
          {model.names.map((name, i) => <li key={i} className="entry mono ui-grid-cols-1 ui-px-0 ui-font-medium">{name}</li>)}
        </ul>}
      </section>}
      {model.missing.length > 0 && <div className="note warn">
        <p className="ui-font-medium">Missing from {model.env ?? 'this environment'}</p>
        <ul aria-label="Missing secrets" className="plain-list ui-mt-1 ui-max-h-28 ui-overflow-y-auto">
          {model.missing.map((name, i) => <li key={i} className="mono">{name}</li>)}
        </ul>
      </div>}
      {model.detail && <p>{model.detail}</p>}
      {(model.unverified || model.agent) && <div className="note warn ui-grid ui-gap-1" role="note">
        {model.unverified && <p>{model.unverified}</p>}
        {model.agent && <p>{model.agent}</p>}
      </div>}
      <ConsentFooter approve="Approve run" valid onDeny={() => host.cancel()} />
    </div>
  </form>
}

function Panel({ host }: { host: RunPanelHost }) {
  const [model, setModel] = useState<RunPresentation | null>(null)
  useEffect(() => { host.ask().then(setModel, host.cancel) }, [host])
  return model && <RunForm model={model} host={host} />
}

const host = window.runPanel
const root = document.getElementById('root')
if (host && root) createRoot(root).render(<Panel host={host} />)
