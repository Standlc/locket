// Generated from the official shadcn/ui New York registry; adapted for this Mac app.
import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const alertVariants = cva(
  "ui-relative ui-w-full ui-rounded-lg ui-border ui-border-solid ui-border-border ui-p-3 ui-text-xs ui-leading-4 [&>svg]:ui-absolute [&>svg]:ui-left-3 [&>svg]:ui-top-3 [&>svg]:ui-text-foreground [&>svg~div]:ui-pl-6 [&>svg~h5]:ui-pl-6",
  {
    variants: {
      variant: {
        default: "ui-bg-background ui-text-foreground",
        destructive:
          "ui-border-destructive/50 ui-text-destructive dark:ui-border-destructive [&>svg]:ui-text-destructive",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>
>(({ className, variant, ...props }, ref) => (
  <div
    ref={ref}
    role="alert"
    data-slot="alert"
    className={cn(alertVariants({ variant }), className)}
    {...props}
  />
))
Alert.displayName = "Alert"

const AlertTitle = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLHeadingElement>
>(({ className, ...props }, ref) => (
  <h5
    ref={ref}
    data-slot="alert-title"
    className={cn("ui-m-0 ui-text-xs ui-font-medium ui-leading-4", className)}
    {...props}
  />
))
AlertTitle.displayName = "AlertTitle"

const AlertDescription = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="alert-description"
    className={cn("ui-mt-1 ui-text-xs ui-leading-4 [&_p]:ui-leading-relaxed", className)}
    {...props}
  />
))
AlertDescription.displayName = "AlertDescription"

export { Alert, AlertTitle, AlertDescription }
