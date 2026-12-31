import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn, controlBase, controlFocus } from "@/lib/utils"

const ghostHover = "hover:ui-bg-[hsl(var(--ui-control-tint))] hover:ui-text-accent-foreground"
// On hover the border takes the fill's tint. Changing background-clip instead cannot fade: the edge would blink.
const outlineBase = "ui-border-[color:var(--ui-button-outline-border)] ui-bg-background/80 ui-bg-clip-padding"

const buttonVariants = cva(
  [controlBase, controlFocus, "ui-inline-flex ui-items-center ui-justify-center ui-gap-1.5 ui-whitespace-nowrap ui-font-medium disabled:ui-pointer-events-none [&_svg]:ui-pointer-events-none [&_svg]:ui-size-3.5 [&_svg]:ui-shrink-0"],
  {
    variants: {
      variant: {
        default:
          "ui-bg-primary/90 ui-text-primary-foreground hover:ui-bg-primary/80",
        destructive:
          "ui-bg-destructive-fill/90 ui-text-destructive-foreground hover:ui-bg-destructive-fill-hover/90 focus-visible:ui-border-destructive focus-visible:ui-ring-destructive/20",
        "destructive-outline":
          `${outlineBase} ui-text-destructive hover:ui-border-destructive/10 hover:ui-bg-destructive/10 focus-visible:ui-border-destructive focus-visible:ui-ring-destructive/20`,
        "destructive-ghost":
          "ui-text-destructive hover:ui-bg-destructive/10 focus-visible:ui-border-destructive focus-visible:ui-ring-destructive/20",
        outline:
          `${outlineBase} hover:ui-border-[color:hsl(var(--ui-control-tint))] hover:ui-bg-[hsl(var(--ui-control-tint))] hover:ui-text-accent-foreground`,
        secondary:
          "ui-bg-[hsl(var(--ui-control-tint))] ui-text-secondary-foreground hover:ui-bg-foreground/10",
        ghost: ghostHover,
        "ghost-muted": `ui-text-muted-foreground ${ghostHover}`,
      },
      size: {
        default: "",
        icon: "ui-w-6 ui-px-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      ref={ref}
      {...props}
    />
  )
)
Button.displayName = "Button"

export { Button, buttonVariants }
