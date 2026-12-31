import type { ComponentProps } from "react"

import { cn } from "@/lib/utils"

const fieldLayout = "ui-flex ui-min-w-0 ui-flex-col ui-gap-1.5"
const labelStyle = "ui-text-xs ui-font-medium ui-leading-4 ui-text-foreground"

function Field({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="field" className={cn(fieldLayout, className)} {...props} />
}

function FieldSet({ className, ...props }: ComponentProps<"fieldset">) {
  return <fieldset data-slot="field-set" className={cn(fieldLayout, "ui-m-0 ui-border-0 ui-p-0", className)} {...props} />
}

function FieldLabel({ className, ...props }: ComponentProps<"label">) {
  return <label data-slot="field-label" className={cn(labelStyle, className)} {...props} />
}

function FieldLegend({ className, ...props }: ComponentProps<"legend">) {
  return <legend data-slot="field-legend" className={cn(labelStyle, "ui-mb-1.5 ui-p-0", className)} {...props} />
}

function FieldDescription({ className, ...props }: ComponentProps<"p">) {
  return <p data-slot="field-description" className={cn("ui-text-xs ui-leading-[18px] ui-text-muted-foreground", className)} {...props} />
}

function FieldError({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="field-error" className={cn("ui-text-xs ui-leading-[18px] ui-text-destructive [overflow-wrap:anywhere]", className)} {...props} />
}

export { Field, FieldSet, FieldLabel, FieldLegend, FieldDescription, FieldError }
