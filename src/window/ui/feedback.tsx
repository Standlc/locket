import { createContext, useCallback, useState, type ReactNode } from 'react'

export interface Notice {
  tone: 'error' | 'warn' | 'info'
  text: string
  /** Pasteable commands (SecretsError hints): `cmd  # note`. */
  hints: string[]
}

export const FeedbackContext = createContext<{
  notice: Notice | null
  onDismiss: () => void
  activeDialog: string | null
  registerDialog: (id: string) => () => void
}>({ notice: null, onDismiss: () => {}, activeDialog: null, registerDialog: () => () => {} })

/** Keep operation feedback inside the active modal's accessible focus scope. */
export function FeedbackProvider({ notice, onDismiss, children }: {
  notice: Notice | null
  onDismiss: () => void
  children: ReactNode
}): React.JSX.Element {
  const [dialogs, setDialogs] = useState<string[]>([])
  const registerDialog = useCallback((id: string) => {
    setDialogs(current => [...current, id])
    return () => setDialogs(current => current.filter(x => x !== id))
  }, [])
  return <FeedbackContext.Provider value={{ notice, onDismiss, activeDialog: dialogs.at(-1) ?? null, registerDialog }}>{children}</FeedbackContext.Provider>
}
