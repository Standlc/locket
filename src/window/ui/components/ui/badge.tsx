import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "ui-inline-flex ui-h-5 ui-items-center ui-rounded ui-border ui-border-solid ui-px-1.5 ui-py-0 ui-text-[11px] ui-leading-4 ui-font-medium",
  {
    variants: {
      variant: {
        default:
          "ui-border-transparent ui-bg-primary ui-text-primary-foreground",
        secondary:
          "ui-border-transparent ui-bg-secondary ui-text-secondary-foreground",
        warning:
          "ui-border-transparent ui-bg-[var(--warn-bg)] ui-text-[var(--warn)]",
        destructive:
          "ui-border-transparent ui-bg-destructive/10 ui-text-destructive",
        outline: "ui-border-border ui-text-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

const Badge = React.forwardRef<HTMLDivElement, BadgeProps>(({ className, variant, ...props }, ref) => (
  <div ref={ref} data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />
))
Badge.displayName = "Badge"

export { Badge, badgeVariants }
