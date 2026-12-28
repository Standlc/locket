/**
 * Browser-safe import parsing shared by the CLI and the native app's file preview. A file is refused whole when a
 * line's name is invalid (its text is not shown: it may be part of a value) or denied (denied-names.ts, such as PATH or
 * NODE_OPTIONS; the name is shown, it is one of that fixed list): nothing is skipped silently. A denied name is often
 * a setting, and the file its only copy, so the error says how to keep it outside Locket and to save it before its
 * line is removed. All of it is in the message, not in hints: the app shows only an import error's message.
 */
import { parseDotenvLines, type DotenvEntry, type DotenvLine } from './dotenv.js'
import { NAME_RE, RESERVED_NAME_PREFIX, SecretsError } from './types.js'
import { DENIED_NAME_RULE, deniedEnvName, keepSettingLines } from './denied-names.js'

/** Match the native import file picker and import_values bridge limits. */
export const MAX_IMPORT_FILE_BYTES = 1024 * 1024
export const MAX_IMPORT_VALUE_BYTES = 1024 * 1024
export const MAX_IMPORT_ENTRIES = 1000
export const MAX_IMPORT_NAME_CHARS = 256

function validatedEntries(parsed: DotenvLine[], what: string): DotenvEntry[] {
  if (parsed.length === 0) throw new SecretsError('invalid_request', `nothing to import: ${what} has no NAME=value lines`)
  const bad = [...new Set(parsed.filter(e => !NAME_RE.test(e.name) || e.name.startsWith(RESERVED_NAME_PREFIX)).map(e => e.line))]
  if (bad.length > 0) {
    const shown = bad.length > 10 ? `${bad.slice(0, 10).join(', ')}, …` : bad.join(', ')
    throw new SecretsError(
      'invalid_name',
      `invalid secret name${bad.length > 1 ? 's on lines' : ' on line'} ${shown} (nothing was imported)\n`
        + `names match [A-Za-z_][A-Za-z0-9_]* and may not start with ${RESERVED_NAME_PREFIX}; the text is not shown, it may be part of a value`,
    )
  }
  const denied = parsed.filter(e => deniedEnvName(e.name) !== null)
  if (denied.length > 0) {
    const names = [...new Set(denied.map(e => e.name))]
    const lines = [...new Set(denied.map(e => e.line))]
    const shown = lines.length > 10 ? `${lines.slice(0, 10).join(', ')}, …` : lines.join(', ')
    throw new SecretsError(
      'invalid_name',
      `${names.join(', ')} on line${lines.length > 1 ? 's' : ''} ${shown} cannot be imported (nothing was imported)\n`
        + `${names.map(n => `${n}: ${deniedEnvName(n)}`).join('\n')}\n${DENIED_NAME_RULE}\n${keepSettingLines(names[0]!, ...names.slice(1))}\n`
        + `the file may hold the only copy of a setting: save it before you remove ${lines.length > 1 ? 'those lines' : 'that line'}, then import again`,
    )
  }
  return parsed.map(e => ({ name: e.name, value: e.value }))
}

/** Existing CLI contract: validate every parsed name, keeping duplicates and permissive ignored lines. */
export function importEntries(text: string, what: string): DotenvEntry[] {
  return validatedEntries(parseDotenvLines(text), what)
}

/**
 * A user-selected file becomes editable draft values. Refuse malformed input before opening the preview; errors
 * describe line numbers only. Repeated names keep their last value and first position, matching the agent import.
 * Empty values are valid .env entries, and whitespace inside quotes is preserved exactly.
 */
export function parseImportFile(text: string, fileName: string): DotenvEntry[] {
  const encoder = new TextEncoder()
  if (encoder.encode(text).byteLength > MAX_IMPORT_FILE_BYTES) {
    throw new SecretsError('invalid_request', 'The import file is larger than 1 MiB.')
  }
  if (text.includes('\0')) throw new SecretsError('invalid_request', 'The import file contains a null character.')
  const lines = parseDotenvLines(text, { strict: true })
  const longName = lines.find(entry => entry.name.length > MAX_IMPORT_NAME_CHARS)
  if (longName !== undefined) {
    throw new SecretsError('invalid_name', `The secret name on line ${longName.line} is longer than ${MAX_IMPORT_NAME_CHARS} characters; nothing was imported.`)
  }
  const parsed = validatedEntries(lines, fileName)
  const byName = new Map<string, string>()
  for (const entry of parsed) byName.set(entry.name, entry.value)
  if (byName.size > MAX_IMPORT_ENTRIES) {
    throw new SecretsError('invalid_request', `Import at most ${MAX_IMPORT_ENTRIES} secrets at a time.`)
  }
  const entries = Array.from(byName, ([name, value]) => ({ name, value }))
  if (entries.reduce((bytes, entry) => bytes + encoder.encode(entry.value).byteLength, 0) > MAX_IMPORT_VALUE_BYTES) {
    throw new SecretsError('invalid_request', 'The imported values total more than 1 MiB.')
  }
  return entries
}
