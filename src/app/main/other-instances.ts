import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Activation } from './activation.js'

const exec = promisify(execFile)

/** `ps -o pid=,comm=` lists executable paths, including spaces, without command arguments. */
export function otherInstancesInProcessList(output: string, pid: number, exe: string): boolean | null {
  const installed = fs.realpathSync.native(exe)
  const name = path.basename(installed)
  let foundSelf = false
  for (const line of output.split('\n')) {
    const row = /^\s*(\d+)\s+(\/.*)$/.exec(line)
    if (!row) continue
    const command = row[2]!
    if (command !== installed) {
      if (path.basename(command) !== name) continue
      try {
        if (fs.realpathSync.native(command) !== installed) continue
      } catch {
        continue
      }
    }
    if (Number(row[1]) !== pid) return true
    foundSelf = true
  }
  return foundSelf ? false : null
}

/** Check before quitting for a restart. Builds packaged with --no-addon can use the macOS process list. */
export async function otherInstancesRunning(activation: Pick<Activation, 'otherInstancesRunning'>): Promise<boolean | null> {
  const native = activation.otherInstancesRunning()
  if (native !== null) return native
  if (process.getuid === undefined) return null
  try {
    const { stdout } = await exec('/bin/ps', ['-xww', '-U', String(process.getuid()), '-o', 'pid=,comm='], {
      env: { LC_ALL: 'en_US.UTF-8' }, timeout: 2_000,
    })
    return otherInstancesInProcessList(stdout, process.pid, process.execPath)
  } catch {
    return null
  }
}
