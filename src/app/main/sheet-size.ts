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
