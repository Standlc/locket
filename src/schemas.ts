/**
 * Zod schemas shared by the vault (file validation) and the agent (request validation). Owner: core.
 * Import `{ z } from 'zod'` (v3 API) only; never `zod/v4`.
 * Vault schemas are structural: no .default(), .transform(), .catch() or .coerce — a parsed vault file is
 * byte-for-byte what canonicalJson will MAC. Vault objects are .strict(); requests are not (forward compat).
 *
 * vaultFileSchema checks shapes and the settings limits of ARCHITECTURE §3 invariant 8; the cross-field invariants
 * (1-7: protector counts, unique ids, names, rule ownership, environments, entries) are checked by the vault module
 * (vault/index.ts `vaultFileProblem`), which readVaultFile runs after the schema.
 */
import { z } from 'zod'
import type {
  CallerContext, GrantChoice, ScopeRule, Settings, TokenDuration, VaultFile,
} from './types.js'
import { MAX_AGENT_EXECUTABLES, MAX_AGENT_MARKERS, NAME_RE } from './types.js'
import type { Request } from './protocol.js'
import { PROTOCOL_VERSION } from './protocol.js'

const b64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/)
const uuid = z.string().uuid()
const iso = z.string().min(20)

export const scopeRuleSchema: z.ZodType<ScopeRule> = z.object({
  kind: z.literal('repo'), identity: z.string().min(1),
}).strict()

/**
 * A format-2 environment, structurally. Name rules (RESERVED_ENV_NAMES, uniqueness) and inject_as rules
 * are invariant 5, checked by the vault module, so the agent can answer them with its pinned messages.
 */
export const environmentSchema = z.object({
  name: z.string().min(1),
  inject_as: z.string().min(1).optional(),
}).strict()

export const encryptedValueSchema = z.object({ nonce: b64, ct: b64, updated_at: iso }).strict()

export const entrySchema = z.object({
  id: uuid,
  env: z.string().min(1),
  name: z.string().min(1),
  // Legacy file tags are accepted only while decoding the authenticated vault.
  kind: z.enum(['value', 'file']),
  value: encryptedValueSchema,
  notes: z.string().optional(),
  created_at: iso,
}).strict()

export const projectSchema = z.object({
  id: uuid,
  name: z.string().min(1),
  scopes: z.array(scopeRuleSchema).length(1),
  environments: z.array(environmentSchema),
  default_env: z.string().min(1).optional(),
  entries: z.array(entrySchema),
  created_at: iso,
}).strict()

// ---------------------------------------------------------------------------
// Settings (ARCHITECTURE §3 invariant 8)

/** Printable ASCII: space to `~`. */
const PRINTABLE_RE = /^[\x20-\x7e]*$/

/**
 * One `agent_executables` entry: `NAME` (1-64 printable characters without `/` or `:`) or `NAME:FRAGMENT` (FRAGMENT:
 * 2-200 printable characters, starting with `/`). The same rule agent/detect.ts parseAgentRule applies.
 */
export function isValidAgentRule(entry: unknown): boolean {
  if (typeof entry !== 'string') return false
  const colon = entry.indexOf(':')
  const name = colon < 0 ? entry : entry.slice(0, colon)
  if (name.length < 1 || name.length > 64 || !PRINTABLE_RE.test(name) || /[/:]/.test(name)) return false
  if (colon < 0) return true
  const fragment = entry.slice(colon + 1)
  return fragment.length >= 2 && fragment.length <= 200 && PRINTABLE_RE.test(fragment) && fragment.startsWith('/')
}

/** One `agent_env_markers` entry: `NAME` or `NAME=VALUE`, NAME matching NAME_RE, VALUE 0-256 printable characters. */
export function isValidAgentMarker(entry: unknown): boolean {
  if (typeof entry !== 'string') return false
  const eq = entry.indexOf('=')
  const name = eq < 0 ? entry : entry.slice(0, eq)
  if (!NAME_RE.test(name)) return false
  if (eq < 0) return true
  const value = entry.slice(eq + 1)
  return value.length <= 256 && PRINTABLE_RE.test(value)
}

const noDuplicates = (list: string[]): boolean => new Set(list).size === list.length

const agentExecutablesSchema = z.array(z.string().refine(isValidAgentRule, {
  message: 'an agent is NAME (1-64 printable characters, no / or :) or NAME:/PATH-FRAGMENT (2-200 characters)',
})).max(MAX_AGENT_EXECUTABLES).refine(noDuplicates, { message: 'the agent list has duplicates' })

const agentEnvMarkersSchema = z.array(z.string().refine(isValidAgentMarker, {
  message: 'a marker is NAME or NAME=VALUE (NAME like an environment variable, VALUE at most 256 printable characters)',
})).max(MAX_AGENT_MARKERS).refine(noDuplicates, { message: 'the marker list has duplicates' })

/** A ZodObject (not refined as a whole), so the agent can use `settingsSchema.partial()` for settings_update. */
export const settingsSchema = z.object({
  lock_on_sleep: z.boolean(),
  agent_idle_minutes: z.number().int().min(1).max(100000),
  clipboard_clear_seconds: z.number().int().min(1).max(3600),
  agent_executables: agentExecutablesSchema,
  agent_env_markers: agentEnvMarkersSchema,
}).strict()

// Compile-time check: the schema's output is exactly Settings.
const _settingsShape: z.ZodType<Settings> = settingsSchema
void _settingsShape

// ---------------------------------------------------------------------------
// Protectors and identity (v1, unchanged)

export const passphraseProtectorSchema = z.object({
  type: z.literal('passphrase'),
  kdf: z.literal('scrypt'),
  N: z.number().int(),
  r: z.number().int(),
  p: z.number().int(),
  salt: b64,
  wrapped: z.object({ nonce: b64, ct: b64 }).strict(),
}).strict()

export const secureEnclaveProtectorSchema = z.object({
  type: z.literal('se'),
  key_blob: b64,
  public_key: b64,
  wrapped: z.object({ ephemeral_pub: b64, nonce: b64, ct: b64 }).strict(),
  created_at: iso,
}).strict()

export const protectorSchema = z.discriminatedUnion('type', [passphraseProtectorSchema, secureEnclaveProtectorSchema])

export const identitySchema = z.object({ public_key: b64, private_key: encryptedValueSchema }).strict()

const oneProtectorEach = {
  // The passphrase protector is mandatory (recovery, SSH); Touch ID adds at most one Secure Enclave protector.
  check: (f: { protectors: { type: string }[] }) =>
    f.protectors.filter(p => p.type === 'passphrase').length === 1 && f.protectors.filter(p => p.type === 'se').length <= 1,
  message: { message: 'exactly one passphrase protector and at most one se protector', path: ['protectors'] },
}

// ---------------------------------------------------------------------------
// Vault file, format 2

export const vaultFileSchema: z.ZodType<VaultFile> = z.object({
  format: z.literal(2),
  id: uuid,
  created_at: iso,
  revision: z.number().int().min(0),
  protectors: z.array(protectorSchema).min(1),
  identity: identitySchema,
  projects: z.array(projectSchema),
  settings: settingsSchema,
  mac: b64,
}).strict().refine(oneProtectorEach.check, oneProtectorEach.message)

// ---------------------------------------------------------------------------
// Requests (protocol 2). Not strict: unknown keys are ignored. Names, environments and project names are checked by
// the agent, which answers them with its pinned messages; the schemas check shapes.

export const repoIdentitySchema = z.object({ identity: z.string(), commonDir: z.string(), root: z.string() })

export const callerContextSchema: z.ZodType<CallerContext> = z.object({
  pid: z.number().int().nonnegative(),
  cwd: z.string().min(1),
  repo: repoIdentitySchema.nullable(),
  command: z.array(z.string()),
  tty: z.boolean(),
  gui: z.boolean(),
  client: z.enum(['cli', 'window']),
})

/** Bounds (1..MAX_GRANT_MINUTES, until-lock availability) are the agent's, checked before the passphrase. */
export const grantChoiceSchema: z.ZodType<GrantChoice> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('once') }),
  z.object({ type: z.literal('minutes'), minutes: z.number().int() }),
  z.object({ type: z.literal('until-lock') }),
])

/** Bounds (1..MAX_TOKEN_MINUTES) are the agent's: `invalid_request` with its own message. */
export const tokenDurationSchema: z.ZodType<TokenDuration> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('minutes'), minutes: z.number().int() }),
  z.object({ type: z.literal('session') }),
])

export const projectRefSchema = z.union([
  z.object({ id: z.string().min(1) }),
  z.object({ name: z.string().min(1) }),
])

const createMissingSchema = z.object({
  project: z.union([
    z.literal(true),
    z.object({ name: z.string(), scopes: z.array(scopeRuleSchema) }),
  ]).optional(),
  env: z.boolean().optional(),
})

const v = z.literal(PROTOCOL_VERSION)
const base = {
  v,
  caller: callerContextSchema,
  auth: z.object({ passphrase: z.string() }).optional(),
  grant: grantChoiceSchema.optional(),
}
const project = projectRefSchema.optional()
const kind = z.literal('value')

export const requestSchema: z.ZodType<Request> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('window_session'), ...base }),
  z.object({ type: z.literal('window_session_status'), v, caller: callerContextSchema }),
  z.object({ type: z.literal('window_session_end'), v, caller: callerContextSchema }),
  z.object({ type: z.literal('status'), v, whoami: z.boolean().optional() }),
  z.object({ type: z.literal('shutdown'), v }),
  z.object({ type: z.literal('setup'), v, caller: callerContextSchema, passphrase: z.string() }),
  z.object({ type: z.literal('list'), ...base }),
  z.object({ type: z.literal('describe_dir'), ...base, dir: z.string() }),
  z.object({ type: z.literal('project_directory'), ...base, project: z.object({ id: z.string().min(1) }) }),
  z.object({ type: z.literal('install_agent_skill'), v, caller: callerContextSchema, project: z.object({ id: z.string().min(1) }), dir: z.string().startsWith('/').max(4096) }),
  z.object({ type: z.literal('run'), ...base, project, env: z.string().optional(), only: z.array(z.string()).optional(), strict: z.boolean().optional(), token: z.string().optional() }),
  z.object({ type: z.literal('get'), ...base, project, env: z.string().optional(), name: z.string(), purpose: z.enum(['reveal', 'copy']), deliver: z.enum(['client', 'clipboard']).optional() }),
  z.object({ type: z.literal('export'), ...base, project, env: z.string().optional() }),
  z.object({ type: z.literal('set'), ...base, project, env: z.string().optional(), name: z.string(), value: b64, kind: kind.optional(), notes: z.string().optional(), replace: z.boolean().optional(), create: createMissingSchema.optional() }),
  z.object({ type: z.literal('update_entry'), ...base, project, env: z.string().optional(), name: z.string(), toName: z.string().optional(), toEnv: z.string().optional(), value: b64.optional(), kind: kind.optional(), notes: z.string().nullable().optional() }),
  z.object({ type: z.literal('remove'), ...base, project, name: z.string(), env: z.string().optional() }),
  z.object({ type: z.literal('rename'), ...base, project, from: z.string(), to: z.string(), env: z.string().optional() }),
  z.object({ type: z.literal('copy_value'), ...base, project, name: z.string(), from: z.string(), to: z.string(), toProject: projectRefSchema.optional(), replace: z.boolean().optional() }),
  z.object({ type: z.literal('import'), ...base, project, env: z.string().optional(), entries: z.array(z.object({ name: z.string(), value: b64 })), create: createMissingSchema.optional() }),
  z.object({ type: z.literal('project_add'), ...base, name: z.string(), scopes: z.array(scopeRuleSchema).optional() }),
  z.object({ type: z.literal('project_rename'), ...base, project: projectRefSchema, to: z.string() }),
  z.object({ type: z.literal('project_remove'), ...base, project: projectRefSchema, deleteEntries: z.boolean().optional() }),
  z.object({ type: z.literal('env_add'), ...base, project, name: z.string(), inject_as: z.string().optional(), create: createMissingSchema.pick({ project: true }).optional() }),
  z.object({ type: z.literal('env_update'), ...base, project, name: z.string(), inject_as: z.string().nullable() }),
  z.object({ type: z.literal('env_remove'), ...base, project, name: z.string(), deleteEntries: z.boolean().optional() }),
  z.object({ type: z.literal('env_rename'), ...base, project, from: z.string(), to: z.string() }),
  z.object({ type: z.literal('env_default'), ...base, project, env: z.string().nullable() }),
  z.object({ type: z.literal('token_request'), ...base, project, env: z.string(), names: z.array(z.string()), duration: tokenDurationSchema, label: z.string().optional() }),
  z.object({ type: z.literal('grants_list'), ...base }),
  z.object({ type: z.literal('grant_revoke'), ...base, id: z.string() }),
  z.object({ type: z.literal('lock'), ...base }),
  z.object({ type: z.literal('settings_update'), ...base, settings: settingsSchema.partial() }),
  z.object({ type: z.literal('passphrase_change'), ...base, current: z.string(), next: z.string() }),
  z.object({ type: z.literal('protector_enroll'), ...base, current: z.string() }),
  z.object({ type: z.literal('protector_remove'), ...base, kind: z.literal('se'), current: z.string() }),
])
