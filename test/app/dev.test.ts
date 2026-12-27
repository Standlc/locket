/** Launcher checks run before Electron, Vite, or any native build starts. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error a plain .mjs script without declarations
import { devPaths, options } from '../../scripts/dev-app.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')

describe('npm run dev', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('uses the worktree vault and can select a free port unless one is specified', () => {
    expect(options([])).toMatchObject({ home: path.join(ROOT, '.tmp-dist', 'locket-dev'), port: 5173, strictPort: false })
    expect(options(['--home', '/tmp/dev', '--port', '6000', '--offscreen', '--watch-agent', '--watch-helper']))
      .toMatchObject({ home: '/tmp/dev', port: 6000, strictPort: true, offscreen: true, 'watch-agent': true, 'watch-helper': true })
    for (const flags of [['--nope'], ['--home'], ['--home', '--offscreen'], ['--port', '0'], ['--port', '70000']]) {
      expect(() => options(flags)).toThrow()
    }
  })

  it('creates a private home and refuses aliases of the normal vault before writing anything', () => {
    const root = fs.realpathSync(fs.mkdtempSync('/tmp/ls-dev-'))
    try {
      vi.stubEnv('HOME', root)
      const normal = path.join(root, 'Library', 'Application Support', 'locket')
      const dev = path.join(root, 'dev')
      expect(devPaths(dev).home).toBe(dev)
      expect(fs.statSync(dev).mode & 0o777).toBe(0o700)
      expect(() => devPaths(normal.toUpperCase())).toThrow('not the normal vault')
      expect(fs.existsSync(normal)).toBe(false)
      fs.mkdirSync(normal, { recursive: true })
      const link = path.join(root, 'alias')
      fs.symlinkSync(normal, link)
      expect(() => devPaths(link)).toThrow('not the normal vault')
      expect(() => devPaths(path.join(root, 'x'.repeat(100)))).toThrow('too long')
      expect(fs.readdirSync(normal)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses the default home at the command line before startup', () => {
    const home = fs.realpathSync(fs.mkdtempSync('/tmp/ls-start-'))
    try {
      const vault = path.join(home, 'Library', 'Application Support', 'locket')
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/dev-app.mjs', '--home', vault], {
        cwd: ROOT, encoding: 'utf8', timeout: 10_000, env: { ...process.env, HOME: home },
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('not the normal vault')
      expect(fs.existsSync(vault)).toBe(false)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
