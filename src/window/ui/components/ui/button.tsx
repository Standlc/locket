import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn, controlBase, controlFocus } from "@/lib/utils"

const ghostHover = "hover:ui-bg-[hsl(var(--ui-control-tint))] hover:ui-text-accent-foreground"
const outlineBase = "ui-border-[color:var(--ui-button-outline-border)] ui-bg-background/80 ui-bg-clip-padding hover:ui-border-transparent hover:ui-bg-clip-border"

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
          `${outlineBase} ui-text-destructive hover:ui-bg-destructive/10 focus-visible:ui-border-destructive focus-visible:ui-ring-destructive/20`,
        "destructive-ghost":
          "ui-text-destructive hover:ui-bg-destructive/10 focus-visible:ui-border-destructive focus-visible:ui-ring-destructive/20",
        "destructive-secondary":
          "ui-bg-destructive/10 ui-text-destructive hover:ui-bg-destructive/20 focus-visible:ui-border-destructive focus-visible:ui-ring-destructive/20",
        outline:
          `${outlineBase} hover:ui-bg-[hsl(var(--ui-control-tint))] hover:ui-text-accent-foreground`,
        secondary:
          "ui-bg-[hsl(var(--ui-control-tint))] ui-text-secondary-foreground hover:ui-bg-foreground/10",
        ghost: ghostHover,
        "ghost-muted": `ui-text-muted-foreground ${ghostHover}`,
        link: "ui-text-primary ui-underline-offset-4 hover:ui-underline",
      },
      size: {
        default: "",
        sm: "",
        lg: "",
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
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        data-slot="button"
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
