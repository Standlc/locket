/**
 * When the app's run and token windows (run.tsx, token.tsx) may approve. The helper's AppKit forms have their own
 * layout. Pure: the pages pass in measurements, so the rules are tested without a DOM.
 *
 * A requester chooses the run window's command (up to 16,384 characters) and, through process names and folders, much
 * of what both windows show. Approve / Allow stays disabled until these parts have been on screen:
 * - Regions of the window (marked data-review in the pages). In the run window: the title, the requesting processes,
 *   the working directory, the command box, the line naming the project and environment, and the warning about the
 *   requester. In the token window: the heading (title, project, environment and the line saying no agent was
 *   detected), the line with the count of secrets and the duration (with the custom amount and unit while they are
 *   shown).
 *   A region counts once all of it has been inside the visible band, at once or across scrolling. The band is the
 *   window less the run window's drag strip at the top and, at the bottom, the footer with Deny and Approve / Allow and
 *   the line asking to scroll. The window is clamped to the display (consent-panel.ts), so a taller form scrolls under
 *   the sticky footer. The line asking to scroll names the first region not yet shown. It never shows at the end of the
 *   page, where it would cover the last lines. Every region lies above the footer in the page, so scrolling can bring
 *   every part of it into the band.
 *   The window never scrolls sideways. The pages wrap every region inside it, so a long name cannot push the rest of a
 *   line past the edge. Should part of a region's content still lie past the left or right edge, nothing of that region
 *   counts, and the line above the footer asks to widen the window instead (also at the end of the page).
 * - The command inside its box, which is at most 192 px tall. A longer command gets a line under the box saying how
 *   many lines continue, and must be scrolled to its end once. When every region has been shown, and the user has not
 *   yet pressed a key, clicked or scrolled, the box takes keyboard focus so the arrow keys scroll it.
 * Nothing else is gated. The lists of secret names and of missing names scroll on their own. The run window's title
 * ('Allow PROGRAM to use N secrets?', server.ts) and the token window's count line say how many secrets are asked for.
 * A request that fits is unchanged: all of it is on screen, so Approve / Allow is enabled and focused at once.
 * What has been shown is remembered, but starts over for a region whose height changes and for every region when the
 * window gets shorter: the window renders hidden at 440 px before it takes the form's height (consent-panel.ts).
 * Nothing ever moves focus to Approve once the user has pressed a key, clicked or scrolled, so a key held down to
 * scroll cannot also approve. The main process still drops all input for 0.35 s after the window appears, and an
 * auto-repeated Return always.
 */

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Bottom padding inside the scrolled content: empty space, not text. */
  padEnd: number
  lineHeight: number
}

export interface ScrollPart {
  /** The text is taller than the box. */
  overflows: boolean
  /** Pixels of text below the visible part; 0 once the end of the text shows. */
  hidden: number
  lineHeight: number
  /** The end of the text has been on screen while it overflowed. */
  reachedEnd: boolean
}

/** Sub-pixel layout can leave text that fits, or a box scrolled to its end, a pixel or two short. */
export const SLACK_PX = 2

/** The part after a measurement; the same object when nothing changed, so a scroll that changes nothing renders nothing. */
export function measurePart(previous: ScrollPart | null, m: ScrollMetrics): ScrollPart {
  const text = m.scrollHeight - m.padEnd
  const overflows = text - m.clientHeight > SLACK_PX
  const below = Math.max(0, text - m.clientHeight - m.scrollTop)
  const hidden = overflows && below > SLACK_PX ? below : 0
  const lineHeight = m.lineHeight > 0 ? m.lineHeight : 18
  const reachedEnd = (previous?.reachedEnd ?? false) || (overflows && hidden === 0)
  if (previous !== null && previous.overflows === overflows && previous.hidden === hidden &&
      previous.lineHeight === lineHeight && previous.reachedEnd === reachedEnd) return previous
  return { overflows, hidden, lineHeight, reachedEnd }
}

/** Nothing of this part is unseen: it fits, or its end has been shown. A part not yet measured counts as unseen. */
export function seen(part: ScrollPart | null): boolean {
  return part !== null && (!part.overflows || part.reachedEnd)
}

/** The line under an overflowing command box; null when the command fits. */
export function commandCue(part: ScrollPart | null): string | null {
  if (part === null || !part.overflows) return null
  if (part.hidden === 0) return 'End of command.'
  const lines = Math.max(1, Math.ceil(part.hidden / part.lineHeight))
  const more = `${lines} more line${lines === 1 ? '' : 's'}`
  return part.reachedEnd ? `${more} below.` : `Command continues: ${more}. Scroll to read all.`
}

/** A vertical stretch in px: of the window (as getBoundingClientRect gives it), or of one region (0 = its top). */
export interface Span {
  top: number
  bottom: number
}

/** A region to review where it lies in the window now. `name` says what it is, in the line asking to scroll. `left` and
 *  `right` are how far its content reaches, which is past its own box when something in it does not wrap. */
export interface RegionLayout extends Span {
  name: string
  left: number
  right: number
}

/** What of one region has been inside the band, in the region's own coordinates. */
export interface RegionCoverage {
  name: string
  /** The region's height when this was gathered. */
  height: number
  /** Part of its content lies past the left or right edge of the window: none of it counts as shown. */
  cut: boolean
  /** Sorted stretches that have been on screen, more than SLACK_PX apart. */
  shown: readonly Span[]
}

/** One measurement of the window. Window coordinates, 0 at the top of the window. */
export interface ReviewLayout {
  /** The window's scroller: the page scrolls when the form is taller than the window. */
  page: ScrollMetrics
  /** The window's width. */
  width: number
  /** How far down from the top of the window the drag strip covers the page; 0 when there is none. */
  strip: number
  /** The top of the footer, which covers the bottom of the window while it sticks there; null when there is none. */
  footer: number | null
  /** The line asking to scroll, which lies over the page just above the footer: its top, and whether the page as last
   *  rendered shows it. Null while it has no box. */
  cue: { top: number; visible: boolean } | null
  /** The regions to review, in page order. */
  regions: readonly RegionLayout[]
}

export interface Review {
  /** The window's scroll. */
  page: ScrollPart
  /** The window's height at the last measurement. */
  viewport: number
  /** One entry per region, in page order. */
  regions: readonly RegionCoverage[]
}

function cutOff(region: RegionLayout, width: number): boolean {
  return region.left < -SLACK_PX || region.right > width + SLACK_PX
}

/** The line asking to scroll can show only while the page continues below the window. At the end it never shows, so
 *  it never covers the last lines of the page. The line asking to widen the window shows wherever the page is. */
function cueMayShow(page: ScrollPart, cut: boolean): boolean {
  return cut || (page.overflows && page.hidden > 0)
}

/** The part of the window where the page can be read. The cue's stretch is left out whenever the cue is visible or may
 *  become visible after this measurement, so nothing it covers counts as shown. */
function band(layout: ReviewLayout, page: ScrollPart): Span {
  const cut = layout.regions.some(region => cutOff(region, layout.width))
  let bottom = layout.page.clientHeight
  if (layout.footer !== null) bottom = Math.min(bottom, layout.footer)
  if (layout.cue !== null && (layout.cue.visible || cueMayShow(page, cut))) bottom = Math.min(bottom, layout.cue.top)
  return { top: layout.strip, bottom }
}

function sameSpans(a: readonly Span[], b: readonly Span[]): boolean {
  return a.length === b.length && a.every((s, i) => s.top === b[i]?.top && s.bottom === b[i]?.bottom)
}

/** Add `add` to sorted stretches, joining those that overlap or are at most SLACK_PX apart. */
function addSpan(spans: readonly Span[], add: Span): Span[] {
  const out: Span[] = []
  let joined = add
  for (const s of spans) {
    if (s.bottom + SLACK_PX < joined.top || joined.bottom + SLACK_PX < s.top) out.push(s)
    else joined = { top: Math.min(joined.top, s.top), bottom: Math.max(joined.bottom, s.bottom) }
  }
  out.push(joined)
  return out.sort((a, b) => a.top - b.top)
}

function cover(previous: RegionCoverage | undefined, region: RegionLayout, view: Span, width: number): RegionCoverage {
  const height = region.bottom - region.top
  const cut = cutOff(region, width)
  // A region whose height changed, or that was or is now cut off at the side, was laid out again: what it showed before
  // says nothing about it now.
  const kept = previous !== undefined && previous.name === region.name && previous.height === height &&
    previous.cut === cut ? previous : null
  const top = Math.max(view.top, region.top) - region.top
  const bottom = Math.min(view.bottom, region.bottom) - region.top
  if (cut || bottom <= top) return kept ?? { name: region.name, height, cut, shown: [] }
  const shown = addSpan(kept?.shown ?? [], { top, bottom })
  return kept !== null && sameSpans(kept.shown, shown) ? kept : { name: region.name, height, cut, shown }
}

/** The review after a measurement; the same object when nothing changed, so a scroll that changes nothing renders
 *  nothing. */
export function measureReview(previous: Review | null, layout: ReviewLayout): Review {
  const page = measurePart(previous?.page ?? null, layout.page)
  const viewport = layout.page.clientHeight
  // The window renders hidden at 440 px, then takes the form's height clamped to the display (consent-panel.ts): what
  // a taller window showed may never have been on screen, so a shorter window starts over.
  const kept = previous !== null && viewport >= previous.viewport ? previous.regions : []
  const view = band(layout, page)
  const regions = layout.regions.map((region, i) => cover(kept[i], region, view, layout.width))
  if (previous !== null && previous.page === page && previous.viewport === viewport &&
      previous.regions.length === regions.length && regions.every((r, i) => r === previous.regions[i])) return previous
  return { page, viewport, regions }
}

/** All of this region has been on screen. A region without height has nothing to show. */
export function regionShown(region: RegionCoverage): boolean {
  return !region.cut && (region.height <= SLACK_PX ||
    region.shown.some(s => s.top <= SLACK_PX && s.bottom >= region.height - SLACK_PX))
}

/** Every region has been on screen. False before the first measurement. */
export function allShown(review: Review | null): boolean {
  return review !== null && review.regions.every(regionShown)
}

/** The line above the actions while a region has not all been on screen, naming the first such region. One cut off at
 *  the side comes first: scrolling cannot show it. */
export function windowCue(review: Review | null): string | null {
  if (review === null) return null
  const cut = review.regions.find(region => region.cut)
  if (cut !== undefined) return `Widen the window to see the ${cut.name} in full.`
  if (!cueMayShow(review.page, false)) return null
  const unseen = review.regions.find(region => !regionShown(region))
  return unseen === undefined ? null : `Scroll to see the ${unseen.name} in full.`
}

export type FocusTarget = 'approve' | 'command' | null

/**
 * Where focus goes before the user's first key, click or scroll: Approve / Allow when it can approve; the command box
 * when every region has been shown but the command has not been scrolled to its end, so the arrow keys scroll it;
 * otherwise nothing, so the arrow keys and Space scroll the window. Focusing never scrolls the window, so the title,
 * process chain and folder stay where they are.
 */
export function initialFocus(p: { approvable: boolean; review: Review | null; command: ScrollPart | null }): FocusTarget {
  if (p.approvable) return 'approve'
  if (allShown(p.review) && p.command !== null && !seen(p.command)) return 'command'
  return null
}
