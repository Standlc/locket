import { clsx, type ClassValue } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

const merge = extendTailwindMerge({ prefix: 'ui-' })

export function cn(...inputs: ClassValue[]): string {
  return merge(clsx(inputs))
}

// Tailwind's preflight is disabled in the native host. Set control geometry and
// border style explicitly so browser defaults cannot add an outset border.
// Hover, press and disabled looks fade as one. The delay keeps an operation that ends at once from blinking every control.
export const controlBase = 'ui-box-border ui-h-6 ui-appearance-none ui-rounded ui-border ui-border-solid ui-border-transparent ui-bg-transparent ui-px-2 ui-py-0 ui-text-xs ui-leading-4 ui-font-normal ui-transition-[color,background-color,border-color,opacity] disabled:ui-delay-100 disabled:ui-cursor-not-allowed disabled:ui-opacity-50'
export const controlFocus = 'focus-visible:ui-outline-none focus-visible:ui-border-ring/50 focus-visible:ui-ring-1 focus-visible:ui-ring-ring/20'
export const fieldControl = cn(
  controlBase,
  'ui-w-full ui-border-0 ui-bg-[hsl(var(--ui-field-background))] placeholder:ui-text-muted-foreground focus-visible:ui-outline-none',
  'aria-[invalid=true]:ui-border-destructive aria-[invalid=true]:ui-ring-1 aria-[invalid=true]:ui-ring-destructive/60',
)
// The highlight follows the pointer: fading, it would show on two items at once.
export const menuItemBase = cn(controlBase, controlFocus, 'ui-transition-none ui-relative ui-flex ui-w-full ui-cursor-default ui-select-none ui-items-center ui-gap-2 ui-outline-none focus:ui-bg-accent focus:ui-text-accent-foreground data-[disabled]:ui-pointer-events-none data-[disabled]:ui-opacity-50 [&_svg]:ui-size-3.5 [&_svg]:ui-shrink-0')
