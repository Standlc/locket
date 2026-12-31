/**
 * The window's tooltips (src/window/ui/components/ui/tooltip.tsx) in a real page: when they open and close depends on how
 * the browser moves the focus and which element is under the pointer, so this sends real mouse and key events to a hidden
 * Electron (fixtures/tooltip-window.ts). Nothing is shown and nothing outside a temporary directory is written. Skipped
 * where the pinned Electron is not installed or there is no graphical session to start it in (ssh).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { build } from 'esbuild'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error a plain .mjs script without declarations
import { buildCss, UI } from '../../scripts/lib/build-ui.mjs'
import type { Request } from './fixtures/tooltip-window.js'

const ELECTRON = path.resolve(import.meta.dirname, '../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const AVAILABLE = process.platform === 'darwin' && fs.existsSync(ELECTRON) &&
  spawnSync('/bin/launchctl', ['managername'], { encoding: 'utf8' }).stdout?.trim() === 'Aqua'

describe.skipIf(!AVAILABLE)('tooltips in a hidden Electron', () => {
  let tmp: string
  let child: ChildProcess
  let replies: AsyncIterator<string>
  let stderr = ''

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-tooltip-')))
    const fixtures = path.join(import.meta.dirname, 'fixtures')
    await build({ entryPoints: [path.join(fixtures, 'tooltip-window.ts')], outfile: path.join(tmp, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'] })
    await build({ entryPoints: [path.join(fixtures, 'tooltip-page.tsx')], outfile: path.join(tmp, 'page.js'), bundle: true, jsx: 'automatic', alias: { '@': UI } })
    await buildCss({ out: tmp, browsers: ['Chrome >= 156'], sheets: false })
    fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="page.js"></script>')
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'locket-tooltip-test', main: 'main.mjs' }))
    child = spawn(ELECTRON, [tmp], { env: { PATH: '/usr/bin:/bin', HOME: tmp, CFFIXED_USER_HOME: tmp, TMPDIR: tmp }, stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr!.on('data', (part: Buffer) => { stderr = (stderr + part.toString()).slice(-4000) })
    child.stdin!.on('error', () => { /* it exited: send() says so */ })
    replies = readline.createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  }, 60_000)

  afterAll(async () => {
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.stdin!.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(timer)
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
  })

  async function send(request: Request): Promise<unknown> {
    child.stdin!.write(JSON.stringify(request) + '\n')
    const line = await replies.next()
    if (line.done === true) throw new Error(`Electron exited\n${stderr}`)
    const reply = JSON.parse(line.value) as { result?: unknown; error?: string }
    if (reply.error !== undefined) throw new Error(reply.error)
    return reply.result
  }
  const page = <T, A extends unknown[]>(fn: (...args: A) => T, ...args: A): Promise<T> =>
    send({ op: 'page', source: `(${fn.toString()})(...${JSON.stringify(args)})` }) as Promise<T>

  /** The bubble of an open tooltip: a closed one stays in the page while it fades out. */
  const BUBBLE = '[data-slot="tooltip-content"]:not([data-state="closed"])'
  const tips = (): Promise<string[]> => page(s => [...document.querySelectorAll(s)].map(el => el.textContent ?? ''), BUBBLE)
  const focused = (): Promise<string | undefined> => page(() => document.activeElement?.id)
  const shows = (...expected: string[]): Promise<void> => expect.poll(tips).toEqual(expected)
  /** Nothing opens in the time a tooltip needs to: the page's delay is 0. */
  const staysClosed = async (): Promise<void> => {
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await tips()).toEqual([])
  }

  const at = (selector: string): Promise<{ x: number; y: number }> => page(s => {
    const r = document.querySelector(s)!.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  }, selector)
  let pointer = { x: 0, y: 0 }
  /** In small steps, as a hand moves it. */
  async function move(to: { x: number; y: number }): Promise<void> {
    const from = pointer
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 6)
    for (let i = 1; i <= steps; i++) {
      pointer = { x: Math.round(from.x + (to.x - from.x) * i / steps), y: Math.round(from.y + (to.y - from.y) * i / steps) }
      await send({ op: 'mouse', type: 'mouseMove', ...pointer })
    }
  }
  const hover = async (selector: string): Promise<void> => move(await at(selector))
  /** Off every control; the tooltips it passed on the way are closed. */
  const away = async (): Promise<void> => { await move({ x: 200, y: 380 }); await shows() }
  async function click(selector: string): Promise<void> {
    await hover(selector)
    await send({ op: 'mouse', type: 'mouseDown', ...pointer })
    await send({ op: 'mouse', type: 'mouseUp', ...pointer })
  }
  const press = async (key: string, shift = false): Promise<void> => {
    // Radix gives an Escape to the last bubble opened, even while it fades out.
    if (key === 'Escape') await expect.poll(() => page(() => document.querySelectorAll('[data-slot="tooltip-content"][data-state="closed"]').length)).toBe(0)
    await send({ op: 'key', key, shift })
  }

  beforeEach(async () => {
    await send({ op: 'open' })
    pointer = { x: 200, y: 380 }
    await expect.poll(() => page(() => document.querySelectorAll('button').length)).toBeGreaterThan(5)
  })

  describe('the focus comes back to a control that nobody is at', () => {
    it.each<[string, () => Promise<void>]>([
      ['Cancel', () => click('#cancel')],
      ['Escape', async () => { await away(); await press('Escape') }],
      ['Escape after typing in its field', async () => { await click('#field'); await press('x'); await away(); await press('Escape') }],
      ['Enter on Cancel, reached with Tab', async () => { await away(); await page(() => document.getElementById('e')!.focus()); await press('Tab'); await expect.poll(focused).toBe('cancel'); await press('Enter') }],
      ['no input, after a Tab in it', async () => { await away(); await press('Tab'); await shows('Tip d'); await page(() => document.getElementById('cancel')!.click()) }],
    ])('a dialog closed with %s', async (_, close) => {
      await click('#open')
      await expect.poll(focused).toBe('field')
      await close()
      await expect.poll(focused).toBe('open')
      await staysClosed()
      await hover('#open')
      await shows('Tip open')
    })

    it('a closed menu', async () => {
      await click('#menu')
      await expect.poll(() => page(() => document.querySelector('[role="menu"]') !== null)).toBe(true)
      await away()
      await press('Escape')
      await expect.poll(focused).toBe('menu')
      await staysClosed()
    })

    it('the window left and returned to', async () => {
      await press('Tab')
      await shows('Tip open')
      await send({ op: 'focus', on: false })
      await shows()
      await send({ op: 'focus', on: true })
      expect(await focused()).toBe('open')
      await staysClosed()
    })
  })

  it('Tab and Shift+Tab open the tooltip of the control they reach, also round the end of the window; Escape and Enter close it', async () => {
    await press('Tab')
    await shows('Tip open')
    await press('Tab')
    await shows('Tip a')
    await press('Tab', true)
    await shows('Tip open')
    await press('Escape')
    await shows()
    await press('Tab', true)
    await shows('Tip menu')
    await press('Tab')
    await shows('Tip open')
    await press('Enter')
    await expect.poll(focused).toBe('field')
    await staysClosed()
  })

  it('moving along the controls shows one tooltip at a time, for the one under the pointer', async () => {
    for (const id of ['a', 'b', 'c', 'b', 'c', 'b', 'a']) {
      await hover(`#${id}`)
      await shows(`Tip ${id}`)
    }
    await away()
  })

  it('fades out when the pointer leaves, and stays open if the pointer comes back during the fade', async () => {
    await hover('#a')
    await shows('Tip a')
    // Watched from inside the page: the fade is shorter than a few round trips.
    const watch = (back: boolean): Promise<{ fading: number; left: number }> => page(async back => {
      const button = document.getElementById('a')!
      const bubble = document.querySelector<HTMLElement>('[data-slot="tooltip-content"]')!
      const frame = (): Promise<unknown> => new Promise(requestAnimationFrame)
      const send = (type: string): boolean => button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }))
      send('pointerout') // React's pointerleave
      let fading = 0
      for (let i = 0; i < 300 && bubble.isConnected; i++) {
        await frame()
        const opacity = Number(getComputedStyle(bubble).opacity)
        if (bubble.dataset['state'] === 'closed' && opacity > 0 && opacity < 1) fading++
        if (back && fading === 1) break
      }
      if (back) send('pointermove')
      await new Promise(resolve => setTimeout(resolve, 400))
      return { fading, left: document.querySelectorAll('[data-slot="tooltip-content"]').length }
    }, back)
    expect(await watch(true)).toEqual({ fading: 1, left: 1 })
    await shows('Tip a')
    const gone = await watch(false)
    expect(gone.fading).toBeGreaterThan(2)
    expect(gone.left).toBe(0)
  })

  it.each([['in the page', 'c', 'b'], ['in a dialog', 'e', 'd']])('%s, a tooltip lets the pointer through to the control it covers', async (_, below, covered) => {
    if (covered === 'd') {
      await click('#open')
      await expect.poll(focused).toBe('field')
    }
    await hover(`#${below}`)
    await shows(`Tip ${below}`)
    // Onto the bubble, where it covers the other control.
    await move(await page((bubble, id) => {
      const [b, c] = [document.querySelector(bubble)!.getBoundingClientRect(), document.getElementById(id)!.getBoundingClientRect()]
      const [top, bottom] = [Math.max(b.top, c.top), Math.min(b.bottom, c.bottom)]
      if (bottom - top < 6) throw new Error('the bubble does not cover the control')
      return { x: Math.round(c.x + c.width / 2), y: Math.round((top + bottom) / 2) }
    }, BUBBLE, covered))
    await shows(`Tip ${covered}`)
    await click(`#${covered}`)
    await expect.poll(() => page(() => document.getElementById('clicked')!.textContent)).toBe(covered)
  })

  it('leaving the control for its bubble closes it, unless it is hoverable', async () => {
    await hover('#open')
    await shows('Tip open')
    await move(await at(BUBBLE))
    await shows()
    await staysClosed()
    await hover('#reach')
    await shows('Tip reach')
    await move(await at(BUBBLE))
    await expect.poll(() => page(s => document.querySelector(s)?.matches(':hover'), BUBBLE)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await tips()).toEqual(['Tip reach'])
    await move({ x: 200, y: 380 })
    // Radix closes it on the first move after the one that left it, and the browser merges moves.
    await expect.poll(async () => { await move({ x: pointer.x + 1, y: pointer.y }); return tips() }).toEqual([])
  })

  it.each(['b', 'edge'])('the arrow points at the centre of #%s, and the text stays inside the bubble', async id => {
    await hover(`#${id}`)
    await expect.poll(async () => (await tips()).length).toBe(1)
    const read = (): Promise<{ off: number; gap: number; hidden: boolean; right: number; overflow: number }> => page((id, s) => {
      const bubble = document.querySelector<HTMLElement>(s)!
      const [control, arrow, box] = [document.getElementById(id)!, bubble.querySelector('svg')!, bubble].map(el => el.getBoundingClientRect())
      const above = bubble.dataset['side'] === 'top'
      return {
        off: Math.abs(arrow!.x + arrow!.width / 2 - control!.x - control!.width / 2),
        gap: above ? control!.top - arrow!.bottom : arrow!.top - control!.bottom,
        hidden: getComputedStyle(bubble.querySelector('svg')!).visibility === 'hidden',
        right: innerWidth - box!.right, overflow: bubble.scrollWidth - bubble.clientWidth,
      }
    }, id, BUBBLE)
    await expect.poll(async () => (await read()).off).toBeLessThan(1) // It opens with a short zoom.
    await expect.poll(async () => (await read()).gap).toBeCloseTo(2, 0)
    expect(await read()).toMatchObject({ hidden: false, overflow: 0 })
    expect((await read()).right).toBeGreaterThanOrEqual(8)
  })
})
