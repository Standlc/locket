/** Shared feedback and shadcn dialogs, menus, and toasts. */
import { Fragment, memo, useContext, useEffect, useId, useRef, useState, type ReactElement, type ReactNode, type KeyboardEvent } from 'react'
import { toast } from 'sonner'
import { Toaster } from '@/components/ui/sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { CircleAlert, X } from 'lucide-react'
import { Dialog as DialogRoot, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

import { FeedbackContext, type Notice } from './feedback.js'
export type { Notice } from './feedback.js'

/** Supplement existing accessible names with pointer and keyboard hints. `hoverable`: see Tooltip. */
export function Tip({ content, children, hoverable }: { content: ReactNode; children: ReactElement; hoverable?: boolean }): React.JSX.Element {
  return <Tooltip hoverable={hoverable}>
    <TooltipTrigger asChild>{children}</TooltipTrigger>
    <TooltipContent>{content}</TooltipContent>
  </Tooltip>
}

const focusableSelector = 'button, input, select, textarea, summary, a[href], [tabindex]'
function tabbable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(focusableSelector)).filter(el => {
    if (el.tabIndex < 0 || el.matches(':disabled, [data-radix-focus-guard]') || el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    for (let p: HTMLElement | null = el; p !== null; p = p.parentElement) {
      if (p.matches('details:not([open])') && !p.querySelector('summary')?.contains(el)) return false
      const style = getComputedStyle(p)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      if (p === root) break
    }
    return true
  })
}

/** Callers open dialogs from several controls, so remember the actual opener instead of a synthetic trigger. */
function useReturnFocus(): (event: Event) => void {
  const previous = useRef(typeof document === 'undefined' ? null : document.activeElement)
  return event => {
    event.preventDefault()
    const target = previous.current
    if (target instanceof HTMLElement && target.isConnected && !target.matches(':disabled')) target.focus({ preventScroll: true })
  }
}

/** Safari 15 lacks checkVisibility: supplement Radix's focus loop for collapsed native disclosures. */
function handleDisclosureTab(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return
  const root = event.currentTarget
  // Nested portalled Radix layers manage their own keyboard flow.
  if (!root.contains(event.target as Node) || (event.target as HTMLElement).closest('[role="dialog"], [role="alertdialog"]') !== root) return
  const all = tabbable(root)
  const first = all[0]
  const last = all.at(-1)
  const active = document.activeElement
  if (!first || active === root || (!event.shiftKey && active === last) || (event.shiftKey && active === first)) {
    event.preventDefault()
    event.stopPropagation()
    ;(event.shiftKey ? last : first)?.focus()
  }
}

function ErrorToast({ notice, onClose }: { notice: Notice; onClose: () => void }): React.JSX.Element {
  const toasterId = useId()
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const [first, ...rest] = notice.text.split('\n')
    let id: string | number | undefined
    // Let the toaster subscribe first, and cancel StrictMode's discarded effect before publishing.
    const timer = setTimeout(() => {
      id = toast.error(
        <div role="alert" data-testid="notice">
          <div>{first}</div>
          {rest.map((line, i) => <div key={i} className="toast-detail">{line}</div>)}
          {notice.hints.map((h, i) => {
            const [cmd, note] = h.split('  # ')
            return <div key={`h${i}`} className="hint"><code>{cmd}</code>{note !== undefined && <span className="muted"> {note}</span>}</div>
          })}
        </div>,
        { toasterId, duration: Infinity, onDismiss: () => close.current() },
      )
    }, 0)
    return () => {
      clearTimeout(timer)
      if (id !== undefined) toast.dismiss(id)
    }
  }, [notice, toasterId])
  return <AppToaster id={toasterId} label="Errors" />
}

function AppToaster({ id, label }: { id: string; label: string }): React.JSX.Element {
  return <Toaster id={id}
    visibleToasts={1} duration={Infinity} closeButton containerAriaLabel={label}
    offset={16} mobileOffset={16} toastOptions={{ closeButtonAriaLabel: 'Dismiss' }} />
}

interface UpdateToastProps {
  version: string
  onInstall(version: string): Promise<void>
  onDismissUpdate(version: string): void
}

function InstallButton({ version, onInstall }: Pick<UpdateToastProps, 'version' | 'onInstall'>): React.JSX.Element {
  const installing = useRef(false)
  const [pending, setPending] = useState(false)
  return <Button type="button" className="ui-ml-auto" disabled={pending} onClick={async () => {
    if (installing.current) return
    installing.current = true
    setPending(true)
    try {
      await onInstall(version)
    } finally {
      installing.current = false
      setPending(false)
    }
  }}>{pending ? 'Restarting…' : 'Update and restart'}</Button>
}

function UpdateToast({ version, onInstall, onDismissUpdate }: UpdateToastProps): React.JSX.Element {
  const toasterId = useId()
  useEffect(() => {
    let id: string | number | undefined
    const timer = setTimeout(() => {
      id = toast(version ? `Locket ${version} is ready to install` : 'A Locket update is ready to install', {
        toasterId, duration: Infinity,
        description: 'Restarting locks your vault.',
        action: <InstallButton version={version} onInstall={onInstall} />,
        onDismiss: () => onDismissUpdate(version),
      })
    }, 0)
    return () => {
      clearTimeout(timer)
      if (id !== undefined) toast.dismiss(id)
    }
  }, [version, toasterId, onInstall, onDismissUpdate])
  return <AppToaster id={toasterId} label="App updates" />
}

export function AppNotice({ updateVersion, onInstall, onDismissUpdate }: Omit<UpdateToastProps, 'version'> & { updateVersion: string | null }): React.JSX.Element | null {
  const { notice, onDismiss, activeDialog } = useContext(FeedbackContext)
  if (activeDialog !== null) return null
  if (notice !== null) return <ErrorToast notice={notice} onClose={onDismiss} />
  return updateVersion === null ? null : <UpdateToast version={updateVersion} onInstall={onInstall} onDismissUpdate={onDismissUpdate} />
}

function DialogFeedback(): React.JSX.Element | null {
  const id = useId()
  const { notice, onDismiss, activeDialog, registerDialog } = useContext(FeedbackContext)
  const alertRef = useRef<HTMLDivElement>(null)
  // Opening a dialog shouldn't repeat a stale error from another action.
  const initialNotice = useRef(notice)
  useEffect(() => registerDialog(id), [id, registerDialog])
  useEffect(() => {
    // A long form can be submitted with the error area far above the visible fields.
    if (alertRef.current?.parentElement?.scrollTop) alertRef.current.scrollIntoView({ block: 'start' })
  }, [notice])
  if (activeDialog !== id || notice === initialNotice.current || notice === null) return null
  const [message, ...details] = notice.text.split('\n')
  return <Alert ref={alertRef} variant="destructive" className="ui-pr-10 ui-break-words" data-testid="notice">
    <CircleAlert className="ui-size-4" aria-hidden="true" />
    <AlertTitle>{message}</AlertTitle>
    {(details.length > 0 || notice.hints.length > 0) && <AlertDescription>
      {details.map((line, index) => <p key={index}>{line}</p>)}
      {notice.hints.map((hint, index) => {
        const [command, note] = hint.split('  # ')
        return <div key={index} className="hint"><code>{command}</code>{note !== undefined && <span> {note}</span>}</div>
      })}
    </AlertDescription>}
    <Button type="button" variant="ghost" size="icon" className="ui-absolute ui-right-2 ui-top-2 ui-text-destructive"
      aria-label="Dismiss" onClick={onDismiss}><X aria-hidden="true" /></Button>
  </Alert>
}

/** Invisible focus guard while system authentication owns interaction; no extra approval card or dimming. */
export function ApprovalOverlay(): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const returnFocus = useReturnFocus()
  return (
    <DialogRoot open>
      <DialogContent ref={ref} showClose={false} data-testid="approval"
        className="ui-z-[70] ui-opacity-0 ui-pointer-events-none"
        overlayClassName="ui-z-[70] ui-bg-transparent"
        onOpenAutoFocus={event => { event.preventDefault(); ref.current?.focus() }}
        onCloseAutoFocus={returnFocus}
        onEscapeKeyDown={event => event.preventDefault()}
        onPointerDownOutside={event => event.preventDefault()}
        onInteractOutside={event => event.preventDefault()}>
        <DialogTitle>Authenticating</DialogTitle>
        <DialogDescription>Complete authentication in the system prompt.</DialogDescription>
      </DialogContent>
    </DialogRoot>
  )
}

/** Keep the form mounted until Radix has finished the exit animation and released its focus scope. */
export function useDialogExit(onClosed: () => void, available = true) {
  const [closing, setClosing] = useState(false)
  const open = available && !closing
  return {
    open,
    close: () => setClosing(true),
    finish: () => {
      if (open) return
      setClosing(false)
      onClosed()
    },
  }
}

// A successful save can make the draft appear to be a duplicate during the fade.
const DialogContents = memo(function DialogContents({ children }: { open: boolean; children: ReactNode }) {
  return <>{children}</>
}, (_, next) => !next.open)

/** Keep the space above the footer inside the scroller so it appears after the last item. */
export function DialogScrollArea({ children }: { children: ReactNode }): React.JSX.Element {
  return <div data-slot="dialog-body" className="-ui-mx-5 ui-grid ui-min-h-0 ui-grid-cols-1 ui-content-start ui-gap-5 ui-overflow-y-auto ui-overscroll-contain ui-scroll-pt-1 ui-scroll-pb-5 ui-px-5 ui-pt-1 ui-pb-5">
    <DialogFeedback />
    {children}
  </div>
}

export function Dialog({ title, description, headerAside, children, dialog, busy, onCloseFocusTarget, showClose = true }: {
  title: string
  description?: ReactNode
  headerAside?: ReactNode
  children: ReactNode
  dialog: ReturnType<typeof useDialogExit>
  busy?: boolean
  onCloseFocusTarget?: () => HTMLElement | null
  showClose?: boolean
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const returnFocus = useReturnFocus()
  return (
    <DialogRoot open={dialog.open} onOpenChange={open => { if (!open && !busy) dialog.close() }}>
      <DialogContent ref={ref} inert={!dialog.open} showClose={showClose}
        onCloseAutoFocus={event => {
          const target = onCloseFocusTarget?.()
          if (target?.isConnected && !target.matches(':disabled')) {
            event.preventDefault()
            target.focus({ preventScroll: true })
          } else returnFocus(event)
          dialog.finish()
        }} onKeyDownCapture={handleDisclosureTab}
        onOpenAutoFocus={event => {
          event.preventDefault()
          const all = ref.current ? tabbable(ref.current) : []
          const first = all.find(el => el.matches('[data-autofocus]'))
            ?? all.find(el => el.matches('input, select, textarea, [role="combobox"]'))
            ?? all.find(el => !el.hasAttribute('data-dialog-close')) ?? ref.current
          first?.focus({ preventScroll: true })
        }}>
        <DialogContents open={dialog.open}>
          <DialogHeader className={showClose ? 'ui-pr-8 [&_h2]:ui-leading-6' : undefined}>
            {headerAside ? <div className="ui-flex ui-flex-wrap ui-items-center ui-justify-between ui-gap-2"><DialogTitle>{title}</DialogTitle>{headerAside}</div> : <DialogTitle>{title}</DialogTitle>}
            {description !== undefined && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {children}
        </DialogContents>
      </DialogContent>
    </DialogRoot>
  )
}

export function Confirm({ title, body, action, danger, available, onClose, onConfirm }: {
  title: string
  body?: ReactNode
  action: string
  danger?: boolean
  available?: boolean
  onClose: () => void
  onConfirm: () => Promise<boolean>
}): React.JSX.Element {
  const returnFocus = useReturnFocus()
  const dialog = useDialogExit(onClose, available)
  return (
    <AlertDialog open={dialog.open} onOpenChange={open => { if (!open) dialog.close() }}>
      <AlertDialogContent inert={!dialog.open} onCloseAutoFocus={event => {
        returnFocus(event)
        dialog.finish()
      }}>
        <AlertDialogHeader>
          {/* Long secret names are repeated in full in the scrollable description. */}
          <AlertDialogTitle className="ui-line-clamp-3">{title}</AlertDialogTitle>
        </AlertDialogHeader>
        <DialogScrollArea>
          <AlertDialogDescription asChild><div className="ui-text-xs ui-leading-relaxed">{body}</div></AlertDialogDescription>
        </DialogScrollArea>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={danger ? 'destructive' : 'default'}
            onClick={async event => {
              event.preventDefault()
              if (await onConfirm()) dialog.close()
            }}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

interface MenuItem { label: string; danger?: boolean; onSelect: () => void }

/** Radix owns the trigger, positioning, roving focus, selection, outside dismissal, and keyboard navigation. */
export function Menu({ items, trigger, open, onOpenChange, tooltip }: {
  items: MenuItem[]
  trigger: ReactElement
  open: boolean
  onOpenChange: (open: boolean) => void
  tooltip: string
}): React.JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const tabTarget = useRef<HTMLElement | null>(null)
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange} modal={false}>
      <Tip content={tooltip}><DropdownMenuTrigger asChild ref={triggerRef}>{trigger}</DropdownMenuTrigger></Tip>
      <DropdownMenuContent align="end" sideOffset={4} collisionPadding={8} loop className="ui-min-w-[144px]"
        onCloseAutoFocus={event => {
          if (tabTarget.current !== null) {
            event.preventDefault()
            tabTarget.current.focus({ preventScroll: true })
            tabTarget.current = null
          } else {
            const dialog = document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')
            if (dialog && !dialog.contains(triggerRef.current)) event.preventDefault()
          }
        }}
        onKeyDown={event => {
          if (event.key !== 'Tab') return
          event.preventDefault()
          const boundary = triggerRef.current?.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]')
          const all = tabbable(boundary ?? document.body).filter(el => !event.currentTarget.contains(el))
          const from = all.indexOf(triggerRef.current!)
          tabTarget.current = all[from + (event.shiftKey ? -1 : 1)]
            ?? (boundary ? (event.shiftKey ? all.at(-1) : all[0]) : triggerRef.current) ?? null
          onOpenChange(false)
        }}>
        {items.map((item, index) => <Fragment key={item.label}>
          {item.danger && index > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem variant={item.danger ? 'destructive' : 'default'}
            onSelect={() => {
              // A dialog opened by this action must return to the persistent trigger, not the disappearing item.
              triggerRef.current?.focus({ preventScroll: true })
              item.onSelect()
            }}>{item.label}</DropdownMenuItem>
        </Fragment>)}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Disable correction and suggestions; password drafts override autocomplete to new-password. */
export const plainInput = {
  spellCheck: false,
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
} as const
