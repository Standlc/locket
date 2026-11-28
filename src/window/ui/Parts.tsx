/** Shared feedback and shadcn dialogs, menus, and toasts. */
import { Fragment, useContext, useEffect, useId, useRef, useState, type ReactElement, type ReactNode, type KeyboardEvent } from 'react'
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

/** Supplement existing accessible names with pointer and keyboard hints. */
export function Tip({ content, children }: { content: ReactNode; children: ReactElement }): React.JSX.Element {
  return <Tooltip>
    <TooltipTrigger asChild>{children}</TooltipTrigger>
    <TooltipContent>{content}</TooltipContent>
  </Tooltip>
}

const focusableSelector = 'button, input, select, textarea, summary, a[href], [tabindex]'
export function tabbable(root: HTMLElement): HTMLElement[] {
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
    ;(event.shiftKey ? last : first)?.focus({ preventScroll: true })
  }
}

export function NoticeBar({ notice, onClose }: { notice: Notice | null; onClose: () => void }): React.JSX.Element | null {
  if (notice?.tone !== 'error') return null
  return <ErrorToast notice={notice} onClose={onClose} />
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
  if (updateVersion !== null && notice?.tone !== 'error') {
    return <UpdateToast version={updateVersion} onInstall={onInstall} onDismissUpdate={onDismissUpdate} />
  }
  return <NoticeBar notice={notice} onClose={onDismiss} />
}

function DialogFeedback(): React.JSX.Element | null {
  const id = useId()
  const { notice, onDismiss, activeDialog, registerDialog } = useContext(FeedbackContext)
  // Opening a dialog shouldn't repeat a stale error from another action.
  const initialNotice = useRef(notice)
  useEffect(() => registerDialog(id), [id, registerDialog])
  if (activeDialog !== id || notice === initialNotice.current || notice?.tone !== 'error') return null
  const [message, ...details] = notice.text.split('\n')
  return <Alert variant="destructive" className="ui-pr-10 ui-break-words" data-testid="notice">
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

export function Dialog({ title, description, headerAside, children, onClose, wide, onCloseFocusTarget, staticLayout, hideTitle, showClose = true }: { title: string; description?: ReactNode; headerAside?: ReactNode; children: ReactNode; onClose: () => void; wide?: boolean; onCloseFocusTarget?: () => HTMLElement | null; staticLayout?: boolean; hideTitle?: boolean; showClose?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const returnFocus = useReturnFocus()
  return (
    <DialogRoot open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent ref={ref} showClose={showClose} data-static-layout={staticLayout || undefined} className={wide ? 'ui-max-w-[540px]' : undefined} {...(description === undefined ? { 'aria-describedby': undefined } : {})}
        onCloseAutoFocus={event => {
          const target = onCloseFocusTarget?.()
          if (target?.isConnected && !target.matches(':disabled')) {
            event.preventDefault()
            target.focus({ preventScroll: true })
          } else returnFocus(event)
        }} onKeyDownCapture={handleDisclosureTab}
        onOpenAutoFocus={event => {
          event.preventDefault()
          const all = ref.current ? tabbable(ref.current) : []
          const first = all.find(el => el.matches('[data-autofocus]'))
            ?? all.find(el => el.matches('input, select, textarea, [role="combobox"]'))
            ?? all.find(el => !el.hasAttribute('data-dialog-close')) ?? ref.current
          first?.focus({ preventScroll: true })
        }}>
        <DialogHeader className={hideTitle ? 'sr-only' : !showClose ? 'ui-pr-0' : undefined}>
          {headerAside ? <div className="dialog-title-row"><DialogTitle>{title}</DialogTitle>{headerAside}</div> : <DialogTitle>{title}</DialogTitle>}
          {description !== undefined && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <DialogFeedback />
        {children}
      </DialogContent>
    </DialogRoot>
  )
}

export function Confirm({ title, body, action, danger, onCancel, onConfirm }: {
  title: string
  body?: ReactNode
  action: string
  danger?: boolean
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const returnFocus = useReturnFocus()
  return (
    <AlertDialog open onOpenChange={open => { if (!open) onCancel() }}>
      <AlertDialogContent onCloseAutoFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild><div className="ui-text-xs ui-leading-relaxed">{body}</div></AlertDialogDescription>
        </AlertDialogHeader>
        <DialogFeedback />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={danger ? 'destructive' : 'default'}
            onClick={event => { event.preventDefault(); onConfirm() }}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export interface MenuItem { label: string; danger?: boolean; onSelect: () => void }

/** Radix owns the trigger, positioning, roving focus, selection, outside dismissal, and keyboard navigation. */
export function Menu({ items, trigger, open, onOpenChange, tooltip }: {
  items: MenuItem[]
  trigger: ReactElement
  open?: boolean
  onOpenChange?: (open: boolean) => void
  tooltip?: string
}): React.JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const tabTarget = useRef<HTMLElement | null>(null)
  const [localOpen, setLocalOpen] = useState(false)
  const isOpen = open ?? localOpen
  const changeOpen = (next: boolean): void => { setLocalOpen(next); onOpenChange?.(next) }
  return (
    <DropdownMenu open={isOpen} onOpenChange={changeOpen} modal={false}>
      {tooltip ? <Tip content={tooltip}><DropdownMenuTrigger asChild ref={triggerRef}>{trigger}</DropdownMenuTrigger></Tip>
        : <DropdownMenuTrigger asChild ref={triggerRef}>{trigger}</DropdownMenuTrigger>}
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
          changeOpen(false)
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
