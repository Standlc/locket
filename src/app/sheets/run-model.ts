/** The helper supplies display text for this single-run approval. */
export interface RunPresentation {
  title: string
  project?: string
  env?: string
  command?: string
  cwd?: string
  detail?: string
  chain?: string
  unverified?: string
  agent?: string
  names: string[]
  missing: string[]
}

// Keep the wire shape understood by earlier helpers. A run window can approve only this invocation.
export const runOnce = { duration: 'once', amount: '30', unit: 'minutes' } as const
export type RunAnswer = typeof runOnce

export interface RunPanelHost {
  ask(): Promise<RunPresentation>
  submit(): void
  cancel(): void
}

export function validRunAnswer(input: unknown): input is RunAnswer {
  if (input === null || typeof input !== 'object') return false
  const answer = input as Partial<RunAnswer>
  return answer.duration === runOnce.duration && answer.amount === runOnce.amount && answer.unit === runOnce.unit
}
