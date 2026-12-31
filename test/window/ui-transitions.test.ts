/** The window's transitions (src/window/ui/lib/utils.ts controlBase, app.css): what fades and what must not jump. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error a plain .mjs script without declarations
import { buildCss } from '../../scripts/lib/build-ui.mjs'
import { buttonVariants } from '../../src/window/ui/components/ui/button.js'
import { controlBase, menuItemBase } from '../../src/window/ui/lib/utils.js'

describe('transitions', () => {
  let tmp: string
  /** Every rule of the compiled app.css: its selector and declarations. */
  let rules: { selector: string; body: string }[]
  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-transitions-'))
    await buildCss({ out: tmp, browsers: ['Chrome >= 156'], sheets: true })
    rules = [...fs.readFileSync(path.join(tmp, 'app.css'), 'utf8').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1]!, body: m[2]! }))
  }, 60_000)
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('no class animates every property: a duration alone does, as transition-property starts as all', () => {
    const timed = rules.filter(r => /transition(-duration)?:/.test(r.body) && !r.selector.startsWith('*')) // * is Reduce Motion
    expect(timed.length).toBeGreaterThan(5)
    expect(timed.filter(r => !/transition-property:|transition:(?!all)[a-z]/.test(r.body) || /transition-property:all/.test(r.body))).toEqual([])
  })

  it('a control fades its colors and its disabled opacity together, and waits before it looks disabled', () => {
    const rule = (part: string): string => rules.filter(r => r.selector.includes(part)).map(r => r.body).join(';')
    expect(controlBase).toContain('ui-transition-[color,background-color,border-color,opacity]')
    expect(rule('.ui-transition-\\[color')).toMatch(/transition-property:color,background-color,border-color,opacity/)
    expect(rule('.disabled\\:ui-delay-100:disabled')).toMatch(/transition-delay:\.1s/)
    expect(rule('.entry-copy-control:disabled .entry-copy-icon')).toMatch(/transition-delay:\.1s/)
  })

  it('hovering an outline button changes nothing that cannot fade', () => {
    for (const variant of ['outline', 'destructive-outline'] as const) {
      const classes = buttonVariants({ variant }).split(' ')
      expect(classes).toContain('ui-bg-clip-padding')
      expect(classes.filter(c => c.startsWith('hover:')).map(c => c.replace(/-(\[|destructive|accent).*/, '')).sort())
        .toEqual(variant === 'outline' ? ['hover:ui-bg', 'hover:ui-border', 'hover:ui-text'] : ['hover:ui-bg', 'hover:ui-border'])
    }
  })

  it('a menu highlight does not trail behind the pointer', () => {
    expect(menuItemBase.split(' ').filter(c => c.startsWith('ui-transition'))).toEqual(['ui-transition-none'])
  })
})
