// Adapted from the shadcn/ui New York checkbox for the app's prefixed zinc theme.
import * as React from "react"
import * as CheckboxPrimitive from "@radix-ui/react-checkbox"
import { Check } from "lucide-react"

import { cn } from "@/lib/utils"

const Checkbox = React.forwardRef<
  React.ElementRef<typeof CheckboxPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, ...props }, ref) => (
  <CheckboxPrimitive.Root
    ref={ref}
    data-slot="checkbox"
    className={cn(
      "ui-grid ui-size-4 ui-shrink-0 ui-place-content-center ui-rounded-[4px] ui-border ui-border-solid ui-border-muted-foreground/60 ui-bg-transparent ui-shadow-sm",
      "focus-visible:ui-outline-none focus-visible:ui-ring-2 focus-visible:ui-ring-ring/50 focus-visible:ui-ring-offset-2 focus-visible:ui-ring-offset-popover disabled:ui-cursor-not-allowed disabled:ui-opacity-50",
      "data-[state=checked]:ui-border-transparent data-[state=checked]:ui-bg-primary data-[state=checked]:ui-text-primary-foreground",
      className
    )}
    {...props}
  >
    <CheckboxPrimitive.Indicator className="ui-grid ui-place-content-center">
      <Check className="ui-size-3" strokeWidth={2.5} aria-hidden="true" />
    </CheckboxPrimitive.Indicator>
  </CheckboxPrimitive.Root>
))
Checkbox.displayName = CheckboxPrimitive.Root.displayName

export { Checkbox }
