import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"
// Generated from the official shadcn/ui New York registry; adapted for this Mac app.
import { cn } from "@/lib/utils"

/** Whether the last input was a key that moves the focus, and the focus has not moved since. */
let keyMovesFocus = false

function TooltipProvider(props: React.ComponentProps<typeof TooltipPrimitive.Provider>): React.JSX.Element {
  React.useEffect(() => {
    const track = (event: Event): void => {
      keyMovesFocus = event.type === 'keydown' && /^(Tab|Arrow|Home|End)/.test((event as KeyboardEvent).key)
    }
    // Keys first, as their handlers can move the focus; the rest last, so a trigger sees the key that focused it.
    // Not the window's blur: in Electron, Tab past the last control leaves the window and comes back to the first.
    const events = ['keydown', 'pointerdown', 'focusin']
    for (const type of events) window.addEventListener(type, track, type === 'keydown')
    return () => { for (const type of events) window.removeEventListener(type, track, type === 'keydown') }
  }, [])
  return <TooltipPrimitive.Provider {...props} />
}

const HoverableContext = React.createContext(false)

/** Closes when the pointer leaves the trigger, unless `hoverable`: then the pointer can move onto the bubble. */
function Tooltip({ hoverable = false, ...props }: Omit<React.ComponentProps<typeof TooltipPrimitive.Root>,
  'disableHoverableContent' | 'open' | 'defaultOpen' | 'onOpenChange'> & { hoverable?: boolean }): React.JSX.Element {
  // Held here, not in Radix: there, a tooltip reopened while its bubble still fades out closes itself at once.
  const [open, setOpen] = React.useState(false)
  return <HoverableContext.Provider value={hoverable}>
    <TooltipPrimitive.Root {...props} disableHoverableContent={!hoverable} open={open} onOpenChange={setOpen} />
  </HoverableContext.Provider>
}

/**
 * Radix opens on every focus. Code also moves the focus back here when a dialog or menu closes, and so does returning to
 * the window, while the pointer is elsewhere: open only when a key moved it.
 */
const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ onFocus, ...props }, ref) => (
  <TooltipPrimitive.Trigger ref={ref} {...props} onFocus={event => {
    onFocus?.(event)
    if (!keyMovesFocus) event.preventDefault() // Radix's own handler then does nothing.
  }} />
))
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 1, collisionPadding = 8, children, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      data-slot="tooltip-content"
      data-hoverable={React.useContext(HoverableContext) || undefined}
      ref={ref}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      // Keeps the arrow off the rounded corners.
      arrowPadding={6}
      className={cn(
        "ui-relative ui-z-[80] ui-max-w-[240px] ui-break-words ui-rounded ui-border ui-border-solid ui-border-border ui-bg-popover ui-px-2 ui-py-1 ui-text-xs ui-leading-4 ui-font-normal ui-text-popover-foreground ui-shadow-md ui-animate-in ui-fade-in-0 ui-zoom-in-95 data-[state=closed]:ui-animate-out data-[state=closed]:ui-fade-out-0 data-[state=closed]:ui-zoom-out-95 data-[side=bottom]:ui-slide-in-from-top-2 data-[side=left]:ui-slide-in-from-right-2 data-[side=right]:ui-slide-in-from-left-2 data-[side=top]:ui-slide-in-from-bottom-2 ui-origin-[--radix-tooltip-content-transform-origin]",
        className
      )}
      {...props}
    >
      {children}
      {/* Starts inside the bubble's border, so its fill opens the border and its open outline carries it on. */}
      <TooltipPrimitive.Arrow asChild width={12} height={5}>
        <svg viewBox="0 0 12 5" aria-hidden="true"><path d="M1 0 4.23 3.23a2.5 2.5 0 0 0 3.54 0L11 0" className="ui-fill-popover ui-stroke-border" /></svg>
      </TooltipPrimitive.Arrow>
    </TooltipPrimitive.Content>
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
