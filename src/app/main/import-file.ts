/**
 * Reads only the .env file the user picked in the native dialog (docs/electron-app.md §7.3 import-file.ts; 0.4
 * ImportFile.swift). Its plaintext becomes a new user draft in the page, never vault data.
 *
 * Rules enforced here:
 * - An absolute path to a regular file with one link (no directory, FIFO, device or hard link), opened with
 *   O_NOFOLLOW at its real path; never inside an app-private directory (the vault home, the default home, by real
 *   path). Node has no F_GETPATH: after opening, the path is resolved again and must still be the same real path,
 *   outside every private directory, and the same file (device and inode) as the open descriptor.
 * - At most 1 MiB (fstat, then a read bounded at 1 MiB + 1 byte, so a file growing after fstat is still refused),
 *   UTF-8 without NUL (a leading byte-order mark is dropped), and parseable as an import of at most 1,000 secrets
 *   (src/import-file.ts, as the page will).
 * - Errors name neither the path nor the contents; read buffers are zeroed.
 */
import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { MAX_IMPORT_FILE_BYTES, parseImportFile } from '../../import-file.js'
import { SecretsError } from '../../types.js'
import type { ImportFile } from '../../protocol.js'
import { realPath } from './agent-start.js'

export class ImportFileError extends Error {}

const UNREADABLE = 'The selected file could not be read.'
const PRIVATE = 'Choose a .env file outside the app’s private data folder.'
const NOT_REGULAR = 'Choose a regular .env file.'
const HARD_LINK = 'Choose a .env file that is not a hard link.'
const TOO_LARGE = 'The import file is larger than 1 MiB.'
const NOT_TEXT = 'Choose a UTF-8 .env text file.'
const CHUNK = 16 * 1024

function inside(candidate: string, dir: string): boolean {
  const d = dir.replace(/\/+$/, '')
  return d === '' || candidate === d || candidate.startsWith(d + '/')
}

export async function readImportFile(file: string, protectedDirs: readonly string[]): Promise<ImportFile> {
  if (!path.isAbsolute(file) || file.includes('\0')) throw new ImportFileError(UNREADABLE)
  const resolved = realPath(file)
  if (resolved === null) throw new ImportFileError(UNREADABLE)
  const dirs = protectedDirs.map(d => realPath(d) ?? path.resolve(d))
  const isPrivate = (p: string): boolean => dirs.some(d => inside(p, d))
  if (isPrivate(resolved)) throw new ImportFileError(PRIVATE)

  let handle: fs.FileHandle
  try {
    handle = await fs.open(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  } catch {
    throw new ImportFileError(UNREADABLE)
  }
  const buffer = Buffer.alloc(CHUNK)
  const chunks: Buffer[] = []
  try {
    const info = await handle.stat().catch(() => null)
    if (info === null || !info.isFile()) throw new ImportFileError(NOT_REGULAR)
    const again = realPath(file)
    const now = again === null ? null : await fs.stat(again).catch(() => null)
    if (again !== resolved || now === null || now.dev !== info.dev || now.ino !== info.ino) throw new ImportFileError(UNREADABLE)
    if (isPrivate(again)) throw new ImportFileError(PRIVATE)
    // A hard link could otherwise move an app-private file outside its protected directory.
    if (info.nlink !== 1) throw new ImportFileError(HARD_LINK)
    if (info.size < 0 || info.size > MAX_IMPORT_FILE_BYTES) throw new ImportFileError(TOO_LARGE)
    let total = 0
    for (;;) {
      let n: number
      try {
        n = (await handle.read(buffer, 0, Math.min(CHUNK, MAX_IMPORT_FILE_BYTES + 1 - total), null)).bytesRead
      } catch {
        throw new ImportFileError(UNREADABLE)
      }
      if (n === 0) break
      chunks.push(Buffer.from(buffer.subarray(0, n)))
      total += n
      if (total > MAX_IMPORT_FILE_BYTES) throw new ImportFileError(TOO_LARGE)
    }
    const data = Buffer.concat(chunks)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    } catch {
      throw new ImportFileError(NOT_TEXT)
    } finally {
      data.fill(0)
    }
    if (text.includes('\0')) throw new ImportFileError(NOT_TEXT)
    try {
      parseImportFile(text, 'the file')
    } catch (e) {
      throw new ImportFileError(e instanceof SecretsError ? e.message : 'This file could not be imported.')
    }
    return { name: path.basename(file), text }
  } finally {
    buffer.fill(0)
    for (const c of chunks) c.fill(0)
    await handle.close().catch(() => undefined)
  }
}
