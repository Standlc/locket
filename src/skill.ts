import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { SecretsError } from './types.js'

const bundled = new URL('../skills/locket/', import.meta.url)
/** SKILL.md comes last, so a checkout that has it also has the files it links to. */
export const SKILL_FILES = ['references/repeated-runs.md', 'references/troubleshooting.md', 'SKILL.md']
const destinations = ['.agents/skills/locket', '.claude/skills/locket']

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code
}

/**
 * The real path of a folder in the checkout, or null when it is missing and `create` is false. Links may lead only to
 * folders inside the checkout: teams link .claude/skills to .agents/skills to keep one copy.
 */
async function skillDirectory(root: string, relative: string, create: boolean): Promise<string | null> {
  let directory = root
  for (const name of relative.split('/')) {
    const next = path.join(directory, name)
    const refused = new SecretsError('exists', `${path.relative(root, next)} must be a folder inside this checkout to install the Locket skill.`)
    if (create) {
      try { await fs.mkdir(next) } catch (error) { if (!hasCode(error, 'EEXIST')) throw error }
    }
    try {
      directory = await fs.realpath(next)
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      if (create) throw refused
      return null
    }
    if (path.relative(root, directory).split(path.sep)[0] === '..' || !(await fs.stat(directory)).isDirectory()) throw refused
  }
  return directory
}

/** Existing skills are user-owned. Only an identical regular file counts as already installed. */
async function alreadyInstalled(file: string, content: Buffer, conflict: SecretsError): Promise<boolean> {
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

/** Give the complete file its name only if that name is still free, including during concurrent installs. */
async function publish(temp: string, file: string): Promise<void> {
  try {
    await fs.link(temp, file)
  } catch (error) {
    if (!hasCode(error, 'ENOTSUP') && !hasCode(error, 'EPERM')) throw error
    // Some drives, such as exFAT ones, have no hard links.
    await fs.copyFile(temp, file, constants.COPYFILE_EXCL)
  }
}

/** Install the release's fixed, reviewable skill in the selected checkout. A retry finishes a partial install. */
export async function installAgentSkill(root: string): Promise<{ directory: string; created: number }> {
  const directory = await fs.realpath(root)
  let created = 0
  try {
    const files = await Promise.all(destinations.flatMap(destination => SKILL_FILES.map(async name => ({
      folder: path.posix.dirname(`${destination}/${name}`),
      name: path.posix.basename(name),
      content: await fs.readFile(new URL(name, bundled)),
      conflict: new SecretsError('exists', `${path.join(directory, destination)} already has a different skill, or one from another version of Locket. If you have no changes to keep there, delete that folder and install again.`),
    }))))
    const missing: typeof files = []
    for (const file of files) {
      const dir = await skillDirectory(directory, file.folder, false)
      if (dir === null || !(await alreadyInstalled(path.join(dir, file.name), file.content, file.conflict))) missing.push(file)
    }
    for (const { folder, name, content, conflict } of missing) {
      const dir = (await skillDirectory(directory, folder, true))!
      const file = path.join(dir, name)
      const temp = path.join(dir, `.locket-${randomUUID()}.tmp`)
      const handle = await fs.open(temp, 'wx', 0o644)
      try {
        await handle.writeFile(content)
        try {
          await publish(temp, file)
          created++
        } catch (error) {
          if (!hasCode(error, 'EEXIST') || !(await alreadyInstalled(file, content, conflict))) throw error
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
