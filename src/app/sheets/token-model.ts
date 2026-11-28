import { MAX_TOKEN_MINUTES } from '../../types.js'

/** Display-only model from the helper. The reply identifies a checkbox by its position in this request. */
export interface TokenPresentation {
  title: string
  chain: string
  bound: string
  project: string
  env: string
  footer: string
  rootPath?: string
  cwd?: string
  label?: string
  noAgent?: string
  names: string[]
  duration: string
  amount: string
  unit: string
}

export interface TokenAnswer {
  selected: number[]
  duration: string
  amount: string
  unit: string
}

export interface TokenPanelHost {
  ask(): Promise<TokenPresentation>
  submit(answer: TokenAnswer): void
  cancel(): void
}

export const durations = [
  ['minutes:15', '15 minutes'], ['minutes:60', '1 hour'], ['minutes:240', '4 hours'],
  ['session', 'Until this session exits'], ['custom', 'Custom…'],
] as const

/** Swift checks the reply against its original model before authentication. */
export function validAnswer(input: unknown, count: number): input is TokenAnswer {
  if (input === null || typeof input !== 'object') return false
  const { selected, duration, amount, unit } = input as Partial<TokenAnswer>
  if (!Array.isArray(selected) || selected.length === 0 || selected.length > count ||
      !selected.every(i => Number.isSafeInteger(i) && i >= 0 && i < count) ||
      new Set(selected).size !== selected.length || !durations.some(([d]) => d === duration)) return false
  const multiplier = unit === 'minutes' ? 1 : unit === 'hours' ? 60 : unit === 'days' ? 1440 : 0
  if (!multiplier || typeof amount !== 'string' || amount.length > 6) return false
  if (duration !== 'custom') return true
  const minutes = Number(amount) * multiplier
  return /^[0-9]{1,6}$/.test(amount) && minutes >= 1 && minutes <= MAX_TOKEN_MINUTES
}
