/**
 * Host adapter for react-remove-scroll-bar's stylesheet-producing component.
 *
 * This app's document is a fixed, non-scrolling shell; panels own their scrollports.
 * There is no body scrollbar gap to compensate. Keep the package's nested lock
 * attribute protocol, with its rules in app.css instead of an injected <style>.
 * react-remove-scroll itself remains unchanged: wheel/touch isolation and nested
 * Radix shards still use the upstream implementation.
 *
 * Build tools alias only the exact package entry, leaving /constants untouched.
 */
import { useEffect } from 'react'

export const lockAttribute = 'data-scroll-locked'

export function RemoveScrollBar(): null {
  useEffect(() => {
    const body = document.body
    const count = (): number => Math.max(0, Number.parseInt(body.getAttribute(lockAttribute) ?? '0', 10) || 0)
    body.setAttribute(lockAttribute, String(count() + 1))
    return () => {
      const remaining = count() - 1
      if (remaining > 0) body.setAttribute(lockAttribute, String(remaining))
      else body.removeAttribute(lockAttribute)
    }
  }, [])
  return null
}
