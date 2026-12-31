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

function inside(root: string, target: string): boolean {
  return path.relative(root, target).split(path.sep)[0] !== '..'
}

/** The real path `target` has, or would have once its missing last parts exist. */
async function realTarget(target: string): Promise<string> {
  try {
    return await fs.realpath(target)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
    return path.join(await realTarget(path.dirname(target)), path.basename(target))
  }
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
      try {
        await fs.mkdir(next)
        await fs.chmod(next, 0o755) // The app installs from the agent, whose umask keeps everything private.
      } catch (error) { if (!hasCode(error, 'EEXIST')) throw error }
    }
    try {
      directory = await fs.realpath(next)
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      // A link may wait for the other copy to create its target, but not for one outside the checkout.
      const target = await fs.readlink(next).then(to => path.resolve(directory, to), () => next)
      if (create || !inside(root, await realTarget(target))) throw refused
      return null
    }
    if (!inside(root, directory) || !(await fs.stat(directory)).isDirectory()) throw refused
  }
  return directory
}

/** Existing skills are user-owned. Only an identical regular file counts as already installed. */
async function compare(file: string, content: Buffer): Promise<'missing' | 'same' | 'different'> {
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size !== content.length) return 'different'
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) return 'different'
      const buffer = Buffer.alloc(content.length + 1)
      const { bytesRead } = await handle.read(buffer)
      return bytesRead === content.length && buffer.subarray(0, bytesRead).equals(content) ? 'same' : 'different'
    } finally { await handle.close() }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return 'missing'
    throw error
  }
}

function conflict(folders: string[]): SecretsError {
  return new SecretsError('exists', `There is already a different skill, or one from another version of Locket, in ${folders.join(' and ')}. If you have no changes to keep there, delete ${folders.length === 1 ? 'that folder' : 'those folders'} and install again.`)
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
      destination,
      folder: path.posix.dirname(`${destination}/${name}`),
      name: path.posix.basename(name),
      content: await fs.readFile(new URL(name, bundled)),
    }))))
    const missing: typeof files = []
    // By real folder, so a shared one is named once, and as the user sees it in the checkout.
    const different = new Map<string, string>()
    for (const file of files) {
      const dir = await skillDirectory(directory, file.folder, false)
      const state = dir === null ? 'missing' : await compare(path.join(dir, file.name), file.content)
      if (state === 'missing') missing.push(file)
      if (state === 'different') {
        const real = (await skillDirectory(directory, file.destination, false))!
        if (!different.has(real)) different.set(real, path.join(directory, file.destination))
      }
    }
    if (different.size > 0) throw conflict([...different.values()])
    for (const { destination, folder, name, content } of missing) {
      const dir = (await skillDirectory(directory, folder, true))!
      const file = path.join(dir, name)
      const temp = path.join(dir, `.locket-${randomUUID()}.tmp`)
      const handle = await fs.open(temp, 'wx', 0o644)
      try {
        await handle.writeFile(content)
        await handle.chmod(0o644)
        try {
          await publish(temp, file)
          created++
        } catch (error) {
          if (!hasCode(error, 'EEXIST')) throw error
          if (await compare(file, content) !== 'same') throw conflict([path.join(directory, destination)])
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
