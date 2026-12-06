/**
 * scripts/build-app-code.mjs: a release build carries no test or dev code (§7.3: the test switches and hooks are
 * compiled out), and the check that enforces it fails on a planted marker. Builds into temporary directories only.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error a plain .mjs script without declarations
import { RELEASE_CHECKED, RELEASE_FORBIDDEN, buildAppCode, checkRelease } from '../../scripts/build-app-code.mjs'

let root: string

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-appcode-')))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8')

describe('release hygiene', () => {
  it('the release main process and preloads hold no test or dev marker; a test build holds them', async () => {
    const release = await buildAppCode({ mode: 'release', out: path.join(root, 'release'), signingTeam: 'ABCDE12345' }) as string
    const test = await buildAppCode({ mode: 'test', out: path.join(root, 'test') }) as string
    expect(read(release, 'main/main.mjs')).toContain('ABCDE12345')
    expect(read(test, 'main/main.mjs')).not.toContain('ABCDE12345')
    const preloads = ['preload/bridge.cjs', 'preload/sheet.cjs', 'preload/token.cjs', 'preload/run.cjs']
    expect(RELEASE_CHECKED).toEqual(['main/main.mjs', ...preloads])
    for (const rel of RELEASE_CHECKED as string[]) {
      const text = read(release, rel)
      expect({ rel, found: (RELEASE_FORBIDDEN as string[]).filter(m => text.includes(m)) }).toEqual({ rel, found: [] })
    }
    // The list is not vacuous: the test build's main process carries every main-process marker.
    const testMain = read(test, 'main/main.mjs')
    expect((RELEASE_FORBIDDEN as string[]).filter(m => !testMain.includes(m))).toEqual([])
    // The hardening is in every build.
    for (const dir of [release, test]) {
      expect(read(dir, 'main/main.mjs')).toContain('disable_non_proxied_udp')
      expect(read(dir, 'main/main.mjs')).toContain('Page.setInterceptFileChooserDialog')
      for (const preload of preloads) expect(read(dir, preload)).toContain('executeInMainWorld')
    }
  }, 120_000)

  it('checkRelease refuses a planted marker in any checked file', async () => {
    const out = path.join(root, 'planted')
    fs.cpSync(path.join(root, 'release'), out, { recursive: true })
    expect(() => checkRelease(out)).not.toThrow()
    for (const rel of RELEASE_CHECKED as string[]) {
      const file = path.join(out, rel)
      const original = fs.readFileSync(file, 'utf8')
      fs.writeFileSync(file, `${original}\nglobalThis.__locketTest = 1\n`)
      expect(() => checkRelease(out)).toThrow(`the release ${rel} carries test or dev code: __locketTest`)
      fs.writeFileSync(file, original)
    }
  })
})
