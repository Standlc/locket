/** The page of test/window/ui-tooltip.test.ts: the window's own Tip, Dialog and Menu, at fixed places. */
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Dialog, Menu, Tip } from '@/Parts'

function Page(): React.JSX.Element {
  const [dialog, setDialog] = useState(false)
  const [menu, setMenu] = useState(false)
  const [clicked, setClicked] = useState('')
  const button = (id: string, hoverable?: boolean): React.JSX.Element =>
    <Tip key={id} content={`Tip ${id}`} hoverable={hoverable}><button id={id} style={{ width: 24, height: 24 }} onClick={() => setClicked(id)} /></Tip>
  const column = { display: 'flex', flexDirection: 'column', width: 24, gap: 2 } as const
  return <TooltipProvider delayDuration={0}>
    <div style={{ ...column, padding: '60px 0 0 100px' }}>
      <Tip content="Tip open"><button id="open" style={{ width: 24, height: 24 }} onClick={() => setDialog(true)} /></Tip>
      {['a', 'b', 'c'].map(id => button(id))}
    </div>
    <div style={{ position: 'fixed', top: 60, left: 300 }}>{button('reach', true)}</div>
    <div style={{ position: 'fixed', top: 60, right: 16 }}>
      <Tip content={'/a/path/without/spaces'.repeat(8)}><button id="edge" style={{ width: 24, height: 24 }} /></Tip>
    </div>
    <div style={{ position: 'fixed', top: 200, left: 300 }}>
      <Menu open={menu} onOpenChange={setMenu} tooltip="Tip menu" trigger={<button id="menu" style={{ width: 24, height: 24 }} />}
        items={[{ label: 'Item', onSelect: () => undefined }]} />
    </div>
    {dialog && <Dialog title="Dialog" onClose={() => setDialog(false)}>
      <input id="field" />
      <div style={column}>{['d', 'e'].map(id => button(id))}</div>
      <button id="cancel" onClick={() => setDialog(false)}>Cancel</button>
    </Dialog>}
    <output id="clicked">{clicked}</output>
  </TooltipProvider>
}

createRoot(document.getElementById('root')!).render(<Page />)
