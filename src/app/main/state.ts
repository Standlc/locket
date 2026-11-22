/**
 * `<home>/window.json` (docs/electron-app.md §7.3 state.ts; 0.4 WindowState.swift): `{"lastProjectId": string | null}`
 * and, in development and test builds only, `"agentCommand": string[]`. Written only by the app. Never holds a value,
 * a passphrase or a token.
 *
 * Rules enforced here:
 * - Read once at open, tolerantly: a missing, oversized (> 64 KiB), non-regular, symlinked or malformed file, or a
 *   field out of bounds (WindowState.validId / validCommand), reads as empty. Release builds ignore agentCommand.
 * - Written 0600 through `window.json.tmp-<pid>` in the same directory (O_NOFOLLOW, fsync) and a rename.
 * - agentCommand is saved only in development and test builds, and only when agent-start.ts would run it for this
 *   executable (the dev rule); anything else is refused and logged without its content.
 */
import fs from 'node:fs'
import type { BuildKind, Logger, WindowStateFile, WindowStateStore } from '../contracts.js'
import { decide } from './agent-start.js'
import { isObject, own, validCommand, validId } from './validate.js'

const MAX_FILE = 64 * 1024

export interface WindowStateOptions {
  /** The running executable for the dev rule (default process.execPath). */
  execPath?: string
}

function load(file: string, build: BuildKind): WindowStateFile {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > MAX_FILE) return { lastProjectId: null }
    const buf = Buffer.alloc(MAX_FILE + 1)
    let n = 0
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null)
      if (r === 0) break
      n += r
      if (n > MAX_FILE) return { lastProjectId: null }
    }
    const o: unknown = JSON.parse(buf.subarray(0, n).toString('utf8'))
    if (!isObject(o)) return { lastProjectId: null }
    const out: WindowStateFile = { lastProjectId: validId(own(o, 'lastProjectId')) }
    const command = build === 'release' ? null : validCommand(own(o, 'agentCommand'))
    if (command !== null) out.agentCommand = command
    return out
  } catch {
    return { lastProjectId: null }
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

function save(file: string, state: WindowStateFile, build: BuildKind): void {
  const object: Record<string, unknown> = { lastProjectId: state.lastProjectId }
  if (build !== 'release') object['agentCommand'] = state.agentCommand ?? []
  const data = Buffer.from(JSON.stringify(object) + '\n', 'utf8')
  const tmp = `${file}.tmp-${process.pid}`
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    let off = 0
    while (off < data.length) off += fs.writeSync(fd, data, off)
    fs.fsyncSync(fd)
  } catch (e) {
    fs.closeSync(fd)
    fs.rmSync(tmp, { force: true })
    throw e
  }
  fs.closeSync(fd)
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

function errnoCode(e: unknown): string {
  return typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : 'unknown'
}

export function openWindowState(file: string, build: BuildKind, log: Logger, opts: WindowStateOptions = {}): WindowStateStore {
  const execPath = opts.execPath ?? process.execPath
  let state = load(file, build)

  const persist = (): void => {
    try {
      save(file, state, build)
    } catch (e) {
      log.event('window_state_unsaved', { why: errnoCode(e) })
    }
  }

  return {
    read() {
      const out: WindowStateFile = { lastProjectId: state.lastProjectId }
      if (state.agentCommand !== undefined) out.agentCommand = [...state.agentCommand]
      return out
    },

    rememberSelection(projectId) {
      const id = projectId === null ? null : validId(projectId)
      if (projectId !== null && id === null) {
        log.event('window_state_refused', { field: 'lastProjectId' })
        return
      }
      if (id === state.lastProjectId) return
      state = { ...state, lastProjectId: id }
      persist()
    },

    saveAgentCommand(command) {
      if (build === 'release') return
      const cmd = validCommand(command)
      const d = cmd === null ? null : decide(build, execPath, cmd)
      if (cmd === null || d === null || d.kind !== 'run') {
        log.event('window_state_refused', { field: 'agentCommand', why: d?.kind === 'refuse' ? d.why : 'invalid' })
        return
      }
      const current = state.agentCommand ?? []
      if (current.length === cmd.length && current.every((a, i) => a === cmd[i])) return
      state = { ...state, agentCommand: cmd }
      persist()
    },
  }
}
