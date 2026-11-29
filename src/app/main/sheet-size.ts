import type { WebContents } from 'electron'

/** Wait for the rendered form's height to change, reading only the DOM in an isolated world. */
export async function nextSheetHeight(contents: WebContents, last: number): Promise<number> {
  const height: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `new Promise(resolve => {
    const measure = () => {
      const form = document.querySelector('form')
      if (!form) return
      const height = Math.ceil(form.getBoundingClientRect().height)
      if (height === ${last}) return
      observer.disconnect()
      resolve(height)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(document.documentElement)
    measure()
  })` }])
  if (typeof height !== 'number' || !Number.isFinite(height)) throw new Error('Invalid sheet height')
  return height
}

/** The form starts transparent so it can be measured and focused while the sheet is hidden.
 * Reveal it at the fitted viewport size. Chromium reports its first contentful paint after drawing the controls.
 */
export async function paintSizedSheet(contents: WebContents, contentHeight: number): Promise<void> {
  const viewportHeight = Math.round(contentHeight / contents.getZoomFactor())
  await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `new Promise(resolve => {
    const reveal = () => {
      if (innerHeight !== ${viewportHeight}) return
      window.removeEventListener('resize', reveal)
      const observer = new PerformanceObserver(list => {
        if (list.getEntriesByName('first-contentful-paint').length === 0) return
        observer.disconnect()
        resolve()
      })
      observer.observe({ type: 'paint', buffered: true })
      document.getElementById('root').classList.remove('ui-opacity-0')
    }
    window.addEventListener('resize', reveal)
    reveal()
  })` }])
}
