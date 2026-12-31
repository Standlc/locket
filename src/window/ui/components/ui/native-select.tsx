import type { ComponentProps } from "react"
import { ChevronDown } from "lucide-react"

import { cn, fieldControl } from "@/lib/utils"

function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <div className="ui-relative ui-flex ui-min-w-0 ui-max-w-full">
      <select
        data-slot="native-select"
        className={cn(fieldControl, "ui-min-w-0 ui-pr-[26px] focus-visible:ui-outline", className)}
        {...props}
      />
      <ChevronDown aria-hidden="true" className="ui-pointer-events-none ui-absolute ui-right-2 ui-top-1/2 -ui-translate-y-1/2 ui-size-3.5 ui-text-muted-foreground" />
    </div>
  )
}

export { NativeSelect }
