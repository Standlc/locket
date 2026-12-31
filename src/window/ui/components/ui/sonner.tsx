// Official shadcn/ui New York Sonner wrapper, adapted to the app's compact controls and system theme.
import * as React from 'react'
import { CircleAlert, X } from 'lucide-react'
import { Toaster as Sonner, type ToasterProps } from 'sonner'

import { cn } from '@/lib/utils'

const Toaster = React.forwardRef<HTMLElement, ToasterProps>(({ className, toastOptions, icons, style, ...props }, ref) => (
  <Sonner
    ref={ref}
    // The existing CSS variables follow system appearance, including for the toast's hover colors.
    theme="light"
    className={cn('toaster ui-group', className)}
    style={{
      fontFamily: 'inherit',
      '--normal-bg': 'hsl(var(--ui-background))',
      '--normal-text': 'hsl(var(--ui-foreground))',
      '--normal-border': 'hsl(var(--ui-border))',
      ...style,
    } as React.CSSProperties}
    icons={{ error: <CircleAlert size={16} aria-hidden="true" />, close: <X size={14} aria-hidden="true" />, ...icons }}
    toastOptions={{
      ...toastOptions,
      classNames: {
        toast: 'toast ui-group !ui-items-start !ui-gap-2 !ui-rounded-xl !ui-border-border !ui-bg-background !ui-py-3 !ui-pl-3 !ui-pr-10 !ui-text-xs !ui-text-foreground !ui-shadow-lg',
        title: '!ui-text-xs !ui-font-medium !ui-leading-4',
        description: '!ui-text-xs !ui-leading-4 !ui-text-muted-foreground',
        icon: '!ui-m-0 !ui-mt-px !ui-size-4 !ui-text-destructive [&_svg]:!ui-m-0 [&_svg]:!ui-size-4',
        closeButton: '!ui-left-auto !ui-right-2 !ui-top-2 !ui-size-6 !ui-transform-none !ui-rounded !ui-border-0 !ui-bg-transparent !ui-text-muted-foreground ![transition-property:opacity,background,color] hover:!ui-bg-accent hover:!ui-text-foreground focus-visible:!ui-shadow-none focus-visible:!ui-outline focus-visible:!ui-outline-1 focus-visible:!ui-outline-ring/50',
        actionButton: 'group-[.toast]:ui-bg-primary group-[.toast]:ui-text-primary-foreground',
        cancelButton: 'group-[.toast]:ui-bg-muted group-[.toast]:ui-text-muted-foreground',
        ...toastOptions?.classNames,
      },
    }}
    {...props}
  />
))
Toaster.displayName = 'Toaster'

export { Toaster }
