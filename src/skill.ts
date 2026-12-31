import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { SecretsError } from './types.js'

const template = new URL('../skills/locket/SKILL.md', import.meta.url)
const guide = new URL('../skills/locket/guide.md', import.meta.url)
const destinations = ['.agents/skills/locket', '.claude/skills/locket']

export function readSkillGuide(): Promise<string> {
  return fs.readFile(guide, 'utf8')
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code
}

/** Walk each component so that a checkout's skill directories cannot be links to another location. */
async function skillDirectory(root: string, relative: string, create: boolean): Promise<string | null> {
  let directory = root
  for (const name of relative.split('/')) {
    directory = path.join(directory, name)
    if (create) {
      try { await fs.mkdir(directory) } catch (error) { if (!hasCode(error, 'EEXIST')) throw error }
    }
    try {
      if (!(await fs.lstat(directory)).isDirectory()) {
        throw new SecretsError('exists', `Use a regular directory for ${path.relative(root, directory)} to install the Locket skill.`)
      }
    } catch (error) {
      if (!create && hasCode(error, 'ENOENT')) return null
      throw error
    }
  }
  return directory
}

/** Existing skills are user-owned. Only an identical regular file counts as already installed. */
async function alreadyInstalled(file: string, content: Buffer): Promise<boolean> {
  const conflict = new SecretsError('exists', `A different skill already exists at ${file}. Review it before installing the Locket skill.`)
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size !== content.length) throw conflict
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) throw conflict
      const buffer = Buffer.alloc(content.length + 1)
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead !== content.length || !buffer.subarray(0, bytesRead).equals(content)) throw conflict
      return true
    } finally { await handle.close() }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

/** Install the release's fixed, reviewable skill in the selected checkout. A retry can finish either destination. */
export async function installAgentSkill(root: string): Promise<{ directory: string; created: number }> {
  const directory = await fs.realpath(root)
  const content = await fs.readFile(template)
  let created = 0
  try {
    const missing: string[] = []
    for (const relative of destinations) {
      const dir = await skillDirectory(directory, relative, false)
      if (dir === null || !(await alreadyInstalled(path.join(dir, 'SKILL.md'), content))) missing.push(relative)
    }
    for (const relative of missing) {
      await skillDirectory(directory, relative, true)
      const dir = path.join(directory, relative)
      const file = path.join(dir, 'SKILL.md')
      const temp = path.join(dir, `.locket-${randomUUID()}.tmp`)
      const handle = await fs.open(temp, 'wx', 0o644)
      try {
        await handle.writeFile(content)
        // Publish the complete file only if the name is still free, including during concurrent installs.
        try {
          await fs.link(temp, file)
          created++
        } catch (error) {
          if (!hasCode(error, 'EEXIST') || !(await alreadyInstalled(file, content))) throw error
        }
      } finally {
        try { await handle.close() } finally { await fs.unlink(temp) }
      }
    }
  } catch (error) {
    if (error instanceof SecretsError) throw error
    throw new SecretsError('io', `Could not install the Locket skill in ${directory} (${(error as NodeJS.ErrnoException).code ?? 'file error'}). Check the folder and its permissions, then try again.`)
  }
  return { directory, created }
}
