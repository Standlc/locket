// Generated from the official shadcn/ui New York registry; adapted for this Mac app.
import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"

import { cn, controlBase, controlFocus } from "@/lib/utils"

const dialogOverlayBase = "ui-fixed ui-inset-0 ui-z-50 ui-bg-black/40 data-[state=open]:ui-animate-in data-[state=closed]:ui-animate-out data-[state=closed]:ui-fade-out-0 data-[state=open]:ui-fade-in-0"

// Standard and confirmation dialogs share the same frame and shadcn animations.
const dialogContentBase = cn(
  "ui-group/dialog ui-fixed ui-left-[50%] ui-top-[50%] ui-z-50 ui-flex ui-flex-col ui-max-h-[80vh] ui-overflow-hidden ui-translate-x-[-50%] ui-translate-y-[-50%]",
  "ui-w-max ui-min-w-[min(400px,calc(100%-32px))] ui-max-w-[min(640px,calc(100%-32px))]",
  "ui-rounded-[24px] ui-border ui-border-solid ui-border-border ui-bg-popover ui-p-5 ui-shadow-lg",
  "[&>*]:ui-min-w-0 [overflow-wrap:anywhere]",
  "ui-duration-200 data-[state=open]:ui-animate-in data-[state=closed]:ui-animate-out data-[state=closed]:ui-fade-out-0 data-[state=open]:ui-fade-in-0",
  "data-[state=closed]:ui-zoom-out-95 data-[state=open]:ui-zoom-in-95 data-[state=closed]:ui-slide-out-to-left-1/2 data-[state=closed]:ui-slide-out-to-top-[48%]",
  "data-[state=open]:ui-slide-in-from-left-1/2 data-[state=open]:ui-slide-in-from-top-[48%]",
)

const Dialog = DialogPrimitive.Root

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(dialogOverlayBase, className)}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    showClose?: boolean
    overlayClassName?: string
  }
>(({ className, children, showClose = true, overlayClassName, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogOverlay className={overlayClassName} />
    <DialogPrimitive.Content
      data-slot="dialog-content"
      ref={ref}
      className={cn(dialogContentBase, className)}
      {...props}
    >
      {children}
      {showClose && <DialogPrimitive.Close aria-label="Close dialog" data-dialog-close data-slot="dialog-close" className={cn(controlBase, controlFocus, "ui-absolute ui-right-5 ui-top-5 ui-inline-flex ui-w-6 ui-items-center ui-justify-center ui-px-0 ui-text-muted-foreground hover:ui-bg-accent hover:ui-text-foreground disabled:ui-pointer-events-none")}>
        <X className="ui-h-3.5 ui-w-3.5" aria-hidden="true" />
      </DialogPrimitive.Close>}
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
))
DialogContent.displayName = DialogPrimitive.Content.displayName

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "ui-mb-4 ui-flex ui-shrink-0 ui-flex-col ui-space-y-1.5 ui-text-left",
      className
    )}
    {...props}
  />
)
DialogHeader.displayName = "DialogHeader"

function DialogForm({ className, ...props }: React.ComponentProps<"form">) {
  return (
    <form
      data-slot="dialog-form"
      className={cn("ui-flex ui-min-h-0 ui-min-w-0 ui-flex-col", className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "ui-flex ui-shrink-0 ui-flex-wrap ui-items-center ui-justify-end ui-gap-2 ui-border-t ui-border-solid ui-border-border ui-pt-5",
        className
      )}
      {...props}
    />
  )
}

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      "ui-text-base ui-font-semibold ui-leading-5 ui-tracking-tight",
      className
    )}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("ui-text-xs ui-leading-4 ui-text-muted-foreground", className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  dialogContentBase,
  dialogOverlayBase,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogForm,
  DialogFooter,
  DialogTitle,
  DialogDescription,
}
