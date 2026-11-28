import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Both locations are private vault directories, including when another vault is selected. */
export function vaultHomeLocations(userHome: string): [string, string] {
  const support = path.join(userHome, 'Library', 'Application Support')
  return [path.join(support, 'locket'), path.join(support, 'load-secrets')]
}

/** Keep an existing installation in place, including its backups and running agent socket. */
export function defaultVaultHome(userHome: string): string {
  const [current, legacy] = vaultHomeLocations(userHome)
  if (existsSync(path.join(current, 'vault.json')) || !existsSync(legacy)) return current
  return legacy
}

/** All state lives under one directory. `LOCKET_HOME` overrides it (tests, multiple vaults). */
export function homeDir(): string {
  const override = process.env['LOCKET_HOME'] || process.env['LOAD_SECRETS_HOME']
  if (override && override.length > 0) return path.resolve(override)
  return defaultVaultHome(os.homedir())
}

export interface StatePaths {
  home: string
  vault: string
  backups: string
  audit: string
  socket: string
  pidFile: string
  agentLog: string
  promptLock: string
  /** Local checkout hints for the native import file picker (0600, metadata only). */
  projectDirectories: string
  /** The window host's state (`{"lastProjectId", "agentCommand"}`, 0600); written only by the host (ARCHITECTURE §15.3). */
  windowState: string
  /** The window host's socket (0600), for `show` from the CLI (ARCHITECTURE §15.1). */
  windowSocket: string
  /** The window host's flock for single instance (ARCHITECTURE §15.1). */
  windowLock: string
}

/** Every state path under one home. Nothing else in the codebase spells these filenames. */
export function pathsFor(home: string): StatePaths {
  return {
    home,
    vault: path.join(home, 'vault.json'),
    backups: path.join(home, 'backups'),
    audit: path.join(home, 'audit.jsonl'),
    socket: path.join(home, 'agent.sock'),
    pidFile: path.join(home, 'agent.pid'),
    agentLog: path.join(home, 'agent.log'),
    promptLock: path.join(home, 'prompt.lock'),
    projectDirectories: path.join(home, 'project-directories.json'),
    windowState: path.join(home, 'window.json'),
    windowSocket: path.join(home, 'window.sock'),
    windowLock: path.join(home, 'window.lock'),
  }
}

/** Paths for the default home (honours LOCKET_HOME at call time). */
export const paths = {
  home: homeDir,
  vault: () => pathsFor(homeDir()).vault,
  backups: () => pathsFor(homeDir()).backups,
  audit: () => pathsFor(homeDir()).audit,
  socket: () => pathsFor(homeDir()).socket,
  pidFile: () => pathsFor(homeDir()).pidFile,
  agentLog: () => pathsFor(homeDir()).agentLog,
  promptLock: () => pathsFor(homeDir()).promptLock,
  windowState: () => pathsFor(homeDir()).windowState,
  windowSocket: () => pathsFor(homeDir()).windowSocket,
  windowLock: () => pathsFor(homeDir()).windowLock,
}

/** mkdir -p with mode 0700 (and chmod 0700 if it already exists). */
export async function ensureHome(home: string): Promise<void> {
  await fs.mkdir(home, { recursive: true, mode: 0o700 })
  await fs.chmod(home, 0o700)
}
