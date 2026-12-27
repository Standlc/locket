import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, Ref, RefObject } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { allShown, measurePart, measureReview } from './review.js'
import type { FocusTarget, Review, ReviewLayout, ScrollMetrics, ScrollPart } from './review.js'

/**
 * The title, project and environment: a region that must have been on screen before approving (review.ts). Its one
 * column is as wide as the window lets it be, not as wide as its longest word, so a long name wraps inside the window.
 */
export function ConsentHeading({ title, project, env, children }: {
  title: string; project?: string; env?: string; children?: ReactNode
}) {
  return <header className="ui-grid ui-grid-cols-1 ui-gap-1.5" data-review="title">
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

/**
 * The duration and, for a custom one, its amount and unit: a region that must have been on screen before allowing
 * (review.ts). Showing or hiding the custom row changes its height, so all of it must then be on screen again.
 */
export function ConsentDuration({ value, onChange, options, units, limit }: {
  value: DurationFields; onChange(value: DurationFields): void
  options: ReadonlyArray<readonly [string, string]>; units: string[]; limit: string
}) {
  return <div className="ui-grid ui-gap-2" data-review="duration">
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

/**
 * Deny and Approve / Allow, sticky at the bottom of the window when the form is taller than it (review.ts; app.css
 * .consent-footer). The form's bottom padding belongs to the footer (`className`), so it stays under the buttons when
 * the footer sticks. Without a top rule, a 12 px band of background above the buttons is taken back from the gap above
 * by a negative margin: a form that fits is laid out as before. Approve is never autofocused (useInitialFocus decides).
 * `cue` names the first part of the request not yet on screen (review.ts windowCue). It lies over the content just
 * above the footer instead of taking space: the main process sizes the window to the form, which starts in a smaller
 * window, and a line that came and went with that first size would make the window jump. It is always laid out, and
 * hidden while there is nothing to say, so useReview can leave out the stretch it would cover before it shows. Its
 * data-shown attribute alone decides whether it shows, for app.css and for useReview alike.
 */
export function ConsentFooter({ approve, valid, cue, approveRef, className, onDeny, children }: {
  approve: string; valid: boolean; cue: string | null; approveRef: Ref<HTMLButtonElement>; className?: string
  onDeny(): void; children?: ReactNode
}) {
  return <footer className={cn('consent-footer ui-flex ui-flex-wrap ui-items-center ui-gap-3 ui-pt-3', className,
    children ? 'ui-border-0 ui-border-t ui-border-solid ui-border-border' : '-ui-mt-3')}>
    <p id="window-cue" className="consent-cue muted" data-cue="window" data-shown={cue ? '' : undefined}
      aria-hidden={cue ? undefined : true}>{cue ?? '\u00a0'}</p>
    {children && <details className="session-details ui-min-w-0 ui-flex-1 open:ui-basis-full">
      <summary>Request details</summary>
      {children}
    </details>}
    <div className="modal-actions ui-ml-auto">
      <Button type="button" variant="ghost-muted" onClick={onDeny}>Deny</Button>
      <Button ref={approveRef} type="submit" disabled={!valid} aria-describedby={cue ? 'window-cue' : undefined}>{approve}</Button>
    </div>
  </footer>
}

function metrics(el: HTMLElement): ScrollMetrics {
  const style = getComputedStyle(el)
  return {
    scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    padEnd: parseFloat(style.paddingBottom) || 0, lineHeight: parseFloat(style.lineHeight) || 0,
  }
}

/** Follow how much of a scroll box is below its visible part (review.ts). Null while there is no box. */
export function useBoxPart(box: RefObject<HTMLElement | null>): ScrollPart | null {
  const [part, setPart] = useState<ScrollPart | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (el === null) return
    const update = (): void => setPart(previous => measurePart(previous, metrics(el)))
    update()
    const resize = new ResizeObserver(update)
    resize.observe(el)
    el.addEventListener('scroll', update, { passive: true })
    return () => {
      resize.disconnect()
      el.removeEventListener('scroll', update)
    }
  }, [box])
  return part
}

/**
 * How far right a region's content reaches: to the edge of its box, or past it when text or a control in it does not
 * wrap. scrollWidth tells when to look, but not how far: it also counts ideographic spaces, which hang past the end of
 * a wrapped line and hide nothing, so blank text is left out here. A region that scrolls sideways itself keeps its
 * content inside its box.
 */
function contentRight(el: HTMLElement, box: DOMRect): number {
  if (el.scrollWidth <= el.clientWidth || ['auto', 'scroll'].includes(getComputedStyle(el).overflowX)) return box.right
  let right = box.right
  for (const control of el.querySelectorAll('input, select')) right = Math.max(right, control.getBoundingClientRect().right)
  const range = document.createRange()
  const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (texts.nextNode()) {
    const text = texts.currentNode as Text
    if (text.parentElement?.closest('.sr-only')) continue // Clipped to one pixel: not on screen anyway.
    for (const word of text.data.matchAll(/\S+/g)) {
      range.setStart(text, word.index)
      range.setEnd(text, word.index + word[0].length)
      right = Math.max(right, range.getBoundingClientRect().right)
    }
  }
  return right
}

/**
 * Where the window, its drag strip (the form's sticky ::before), the footer, the cue and each region lie now. Whether
 * the cue shows is read from the attribute that decides it, never from its computed visibility: that can still be the
 * old one after a render, while a transition runs (with Reduce Motion on, app.css makes every change a short one).
 */
function layoutOf(root: HTMLElement, form: HTMLElement): ReviewLayout {
  const strip = getComputedStyle(form, '::before')
  const footer = form.querySelector('.consent-footer')
  const cue = form.querySelector<HTMLElement>('[data-cue="window"]')
  const cueBox = cue?.getBoundingClientRect()
  return {
    page: { ...metrics(root), padEnd: 0 },
    width: root.clientWidth,
    strip: strip.position === 'sticky' ? (parseFloat(strip.top) || 0) + (parseFloat(strip.height) || 0) : 0,
    footer: footer === null ? null : footer.getBoundingClientRect().top,
    cue: cue && cueBox && cueBox.height > 0 ? { top: cueBox.top, visible: cue.dataset['shown'] !== undefined } : null,
    regions: Array.from(form.querySelectorAll<HTMLElement>('[data-review]'), el => {
      const box = el.getBoundingClientRect()
      return { name: el.dataset['review'] ?? '', top: box.top, bottom: box.bottom, left: box.left, right: contentRight(el, box) }
    }),
  }
}

/** How often the page is measured while a region has not all been on screen, whatever else happens. */
const REMEASURE_MS = 250

/**
 * Follow what of the form's regions (its data-review elements) has been on screen (review.ts measureReview). It
 * measures on every scroll, on resizes of the window, the page and each region, and after every render of the form
 * (such as one that shows or hides the cue) before that is painted. While a region is still unseen it also measures
 * every REMEASURE_MS, so no change that none of these report can leave a page that is all on screen waiting for ever.
 * Null until the first measurement.
 */
export function useReview(form: RefObject<HTMLFormElement | null>): Review | null {
  const [review, setReview] = useState<Review | null>(null)
  const measure = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const root = document.scrollingElement
    const el = form.current
    if (!(root instanceof HTMLElement) || el === null) return
    const update = (): void => {
      // Read the layout now: an update can be applied later, when the page may have scrolled on.
      const layout = layoutOf(root, el)
      setReview(previous => measureReview(previous, layout))
    }
    measure.current = update
    const resize = new ResizeObserver(update)
    for (const target of [root, el, ...el.querySelectorAll('[data-review]')]) resize.observe(target)
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      measure.current = () => {}
      resize.disconnect()
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [form])
  // A measurement that changes nothing keeps the same review (measureReview), so this does not render again.
  useLayoutEffect(() => { measure.current() })
  const waiting = !allShown(review)
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => measure.current(), REMEASURE_MS)
    return () => clearInterval(timer)
  }, [waiting])
  return review
}

/**
 * Move focus to `target` (review.ts initialFocus) without scrolling, until the user's first key, click or scroll. The
 * target can change before then because the main process resizes the window to the form before showing it.
 */
export function useInitialFocus(target: FocusTarget, approve: RefObject<HTMLButtonElement | null>,
  command?: RefObject<HTMLElement | null>): void {
  const touched = useRef(false)
  useEffect(() => {
    const touch = (): void => { touched.current = true }
    const events = ['keydown', 'pointerdown', 'wheel'] as const
    for (const type of events) window.addEventListener(type, touch, { capture: true, passive: true })
    return () => { for (const type of events) window.removeEventListener(type, touch, { capture: true }) }
  }, [])
  useLayoutEffect(() => {
    if (touched.current) return
    const el = target === 'approve' ? approve.current : target === 'command' ? command?.current ?? null : null
    if (el !== null) el.focus({ preventScroll: true })
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }, [target, approve, command])
}
