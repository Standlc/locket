/**
 * The packaging scripts' pure parts (scripts/build-app.mjs, scripts/verify-app.mjs) and the committed packaging files:
 * the identity rules, the codesign argv, TEAM from the helper's generated source into the staged signing.js, the
 * table of §3 (identifiers and entitlements per place), the fuses of §7.2, the pinned Node, the Info.plist keys, the
 * entitlement files and the cask; build.sh's release-flavour options (refused before anything compiles); the source
 * rules (a clean commit or --allow-dirty, the files git sees, checked blob by blob) on scratch repositories; the
 * Electron zip pinned by the lockfile's electron package (the build's fetch, @electron/get and packager given a fake
 * downloader and a temporary cache), the @electron/get settings the build refuses, and the update feed recorded; the
 * archives' top level (a symlinked app fails). Nothing here downloads or packages anything; the only signature is an
 * ad hoc one on a scratch bundle in a temporary directory.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error untyped script module
import {
  CLEAN_PATHS, NODE_SHA256, PACKAGE_LINE, RELEASE_REPOSITORY, SIGNING_LINE, SOURCE_PATHS, buildInfo, checkElectronDownloadSettings, checkNoNodeModulesAbove,
  checkSource, codesignArgs, electronChecksums, electronDownloadSettings, fetchElectronZip, parseArgs, parsePorcelain, sourceState, stageSource,
  stagedElectronChecksums, teamFromSwift, updateFeedInfo, updateFeedLine, withTeam,
} from '../scripts/build-app.mjs'
// @ts-expect-error untyped script module
import { ELECTRON_VERSION } from '../scripts/build-app-code.mjs'
// @ts-expect-error untyped script module
import { ASAR_FILES, Checks, EXPECTED_FUSES, JIT, LS_ENVIRONMENT, NODE_ENTITLEMENTS, NODE_VERSION, archiveRootFailures, archivesNextTo, compiledTeam, expectedCode, verifyArchives } from '../scripts/verify-app.mjs'

const plist = (file: string): Record<string, unknown> =>
  JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', file], { encoding: 'utf8' })) as Record<string, unknown>

describe('build-app.mjs options', () => {
  it('an identity is required; ad hoc only when asked for', () => {
    expect(() => parseArgs([], {})).toThrow(/no signing identity/)
    expect(parseArgs(['--allow-ad-hoc'], {})).toMatchObject({ identity: '-', adHoc: true })
    expect(parseArgs(['--identity', '-'], {})).toMatchObject({ identity: '-', adHoc: true })
    expect(parseArgs([], { CODESIGN_IDENTITY: 'Developer ID Application: X (ABCDE12345)' })).toMatchObject({ adHoc: false })
    expect(parseArgs(['--identity', 'Developer ID Application: Y (ABCDE12345)'], { CODESIGN_IDENTITY: 'Z' }).identity).toBe('Developer ID Application: Y (ABCDE12345)')
    expect(() => parseArgs(['--identity'], {})).toThrow(/needs a value/)
    expect(() => parseArgs(['--nope', '--allow-ad-hoc'], {})).toThrow(/unknown option/)
  })

  it('the activation addon is required unless --no-addon', () => {
    expect(parseArgs(['--allow-ad-hoc'], {}).noAddon).toBe(false)
    expect(parseArgs(['--allow-ad-hoc', '--no-addon'], {}).noAddon).toBe(true)
  })

  it('native/helper/build.sh: the release flavour only into --out, never native/helper/bin (refused before compiling)', () => {
    const build = (args: string[]) => spawnSync('/bin/bash', [path.resolve('native', 'helper', 'build.sh'), ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
    expect(build(['--release'])).toMatchObject({ status: 2, stderr: expect.stringContaining('--release needs --out') })
    expect(build(['--out', '/nonexistent/x'])).toMatchObject({ status: 2, stderr: expect.stringContaining('--out is for --release only') })
    expect(build(['--out'])).toMatchObject({ status: 2, stderr: expect.stringContaining('--out needs a directory') })
    expect(build(['--nope'])).toMatchObject({ status: 2, stderr: expect.stringContaining('unknown option --nope') })
    const text = fs.readFileSync(path.resolve('native', 'helper', 'build.sh'), 'utf8')
    expect(text).toMatch(/if \[ "\$FLAVOR" = release \]; then FLAGS\+=\(-D LS_RELEASE\); fi/)
  })

  it('build-app.mjs builds the release helper and addon from staging and uses the staged Finder layout', () => {
    const text = fs.readFileSync(path.resolve('scripts', 'build-app.mjs'), 'utf8')
    expect(text).toContain("'build.sh'), '--release', '--out', helperDir]")
    expect(text).not.toMatch(/'native', 'helper', '\.build'|'native', 'helper', 'bin'|Sources', 'SigningTeam\.swift'/)
    expect(text).toContain("path.join(src, 'native', 'app-addon', 'build.sh')")
    expect(text).toContain("path.join(src, 'packaging', 'dmg')")
    expect(text).toContain("path.join(layout, 'build.py'), app, background, candidate")
  })

  it('build-app.mjs: everything from the staged source and its lockfile node_modules, never the repository\'s', () => {
    const text = fs.readFileSync(path.resolve('scripts', 'build-app.mjs'), 'utf8')
    expect(text).toContain("run('/bin/bash', [path.join(src, 'native', 'helper', 'build.sh'), '--release', '--out', helperDir]")
    expect(text).toContain("run('npm', ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir })")
    expect(text).toContain("run(path.join(src, 'node_modules', '.bin', 'tsc'), ['-p', path.join(src, 'tsconfig.json')")
    for (const name of ["'scripts/build-app-code.mjs'", "'scripts/verify-app.mjs'", "'@electron/packager'", "'@electron/fuses'", "'@electron/notarize'"]) {
      expect(text).toContain(`await stagedImport(src, ${name})`)
    }
    // No static or dynamic import of build code or libraries, and no path into the repository's node_modules or packaging.
    expect(text).not.toMatch(/from '\.\/build-app-code\.mjs'|import\('@electron\/|ROOT, 'node_modules'|ROOT, 'packaging'|ROOT, 'native'|LAUNCHER_SOURCE/)
    expect(SOURCE_PATHS).toEqual(['package.json', 'package-lock.json', 'tsconfig.json', 'tailwind.config.js', 'src', 'scripts', 'skills/locket', 'packaging', 'native/helper', 'native/app-addon'])
    expect(CLEAN_PATHS).toEqual(['package.json', 'package-lock.json', 'tsconfig.json', 'tailwind.config.js', 'src', 'scripts', 'skills/locket', 'packaging', 'native'])
  })

  it('a dirty tree needs --allow-dirty; --allow-ad-hoc implies it, --identity - or CODESIGN_IDENTITY=- does not', () => {
    expect(parseArgs(['--allow-ad-hoc'], {})).toMatchObject({ allowDirty: false, dirtyAllowed: '--allow-ad-hoc' })
    expect(parseArgs(['--identity', '-'], {}).dirtyAllowed).toBeNull()
    expect(parseArgs([], { CODESIGN_IDENTITY: '-' }).dirtyAllowed).toBeNull()
    expect(parseArgs(['--allow-ad-hoc'], { CODESIGN_IDENTITY: 'Developer ID Application: X (ABCDE12345)' }).dirtyAllowed, 'not ad hoc').toBeNull()
    expect(parseArgs(['--identity', 'Developer ID Application: X (ABCDE12345)', '--allow-dirty'], {})).toMatchObject({ allowDirty: true, dirtyAllowed: '--allow-dirty' })
    expect(parseArgs(['--allow-dirty', '--identity', '-'], {}).dirtyAllowed).toBe('--allow-dirty')
    const state = { commit: 'a'.repeat(40), dirty: true, changes: ['?? native/helper/Sources/Experiment.swift'] }
    expect(() => checkSource(state, parseArgs(['--identity', '-'], {}))).toThrow(/differs from HEAD a{12}[\s\S]*\?\? native\/helper\/Sources\/Experiment\.swift[\s\S]*--allow-dirty/)
    expect(() => checkSource(state, parseArgs(['--identity', '-', '--allow-dirty'], {}))).not.toThrow()
    expect(() => checkSource(state, parseArgs(['--allow-ad-hoc'], {}))).not.toThrow()
    expect(() => checkSource({ ...state, dirty: false, changes: [] }, parseArgs(['--identity', '-'], {}))).not.toThrow()
    expect(parsePorcelain(' M src/a.ts\0R  src/new.ts\0src/old.ts\0?? native/x.swift\0')).toEqual([' M src/a.ts', 'R  src/new.ts', '?? native/x.swift'])
  })

  it('--arch arm64, x64 or both; the host arch by default', () => {
    expect(parseArgs(['--allow-ad-hoc'], {}).archs).toEqual([process.arch === 'arm64' ? 'arm64' : 'x64'])
    expect(parseArgs(['--allow-ad-hoc', '--arch', 'both'], {}).archs).toEqual(['arm64', 'x64'])
    expect(parseArgs(['--allow-ad-hoc', '--arch', 'x64'], {}).archs).toEqual(['x64'])
    expect(() => parseArgs(['--allow-ad-hoc', '--arch', 'universal'], {})).toThrow(/--arch/)
  })

  it('the update feed: --update-feed, else LOCKET_UPDATE_FEED, else none; where it came from is kept, and printed loudly', () => {
    expect(parseArgs(['--allow-ad-hoc'], {})).toMatchObject({ updateFeed: '', updateFeedFrom: null })
    expect(parseArgs(['--allow-ad-hoc'], { LOCKET_UPDATE_FEED: '' })).toMatchObject({ updateFeed: '', updateFeedFrom: null })
    expect(parseArgs(['--allow-ad-hoc'], { LOCKET_UPDATE_FEED: 'https://feed.example/a' })).toMatchObject({ updateFeed: 'https://feed.example/a', updateFeedFrom: 'LOCKET_UPDATE_FEED' })
    expect(parseArgs(['--allow-ad-hoc', '--update-feed', 'https://feed.example/b'], { LOCKET_UPDATE_FEED: 'https://feed.example/a' }))
      .toMatchObject({ updateFeed: 'https://feed.example/b', updateFeedFrom: '--update-feed' })
    expect(parseArgs(['--allow-ad-hoc', '--update-feed', ''], { LOCKET_UPDATE_FEED: 'https://feed.example/a' })).toMatchObject({ updateFeed: '', updateFeedFrom: null })

    const fromEnv = parseArgs(['--allow-ad-hoc'], { LOCKET_UPDATE_FEED: 'https://feed.example/a' })
    expect(updateFeedLine(fromEnv)).toMatch(/^!! UPDATE FEED OVERRIDDEN by LOCKET_UPDATE_FEED: https:\/\/feed\.example\/a\b/)
    expect(updateFeedLine(parseArgs(['--allow-ad-hoc'], {}))).toMatch(/^== update feed: the GitHub release feed/)
  })

  it('the effective update feed: the compiled-in one, else the app\'s own GitHub release feed for that version and arch', async () => {
    const { githubUpdateFeed } = await import('../src/updates.js')
    for (const arch of ['arm64', 'x64']) {
      expect(updateFeedInfo(parseArgs(['--allow-ad-hoc'], {}), '1.2.3', arch)).toEqual({ url: githubUpdateFeed('1.2.3', arch), overridden: false })
    }
    expect(updateFeedInfo(parseArgs(['--allow-ad-hoc'], { LOCKET_UPDATE_FEED: 'https://feed.example/a' }), '1.2.3', 'arm64'))
      .toEqual({ url: 'https://feed.example/a', overridden: true, from: 'LOCKET_UPDATE_FEED' })
    expect(fs.readFileSync(path.resolve('src', 'updates.ts'), 'utf8')).toContain(`const REPOSITORY = '${RELEASE_REPOSITORY}'`)
  })
})

describe('build-app.mjs: the Electron zip is pinned by the lockfile', () => {
  const PKG = { name: 'electron', version: '45.4.1' }
  const A = 'a'.repeat(64)
  /** The options @electron/get's mirrorVar (artifact-utils.js) reads from the environment, and each name it tries for one. */
  const ELECTRON_GET_SETTINGS = ['mirror', 'nightlyMirror', 'customDir', 'customFilename', 'customVersion']
  const spellings = (setting: string): string[] => {
    const snake = setting.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
    return [`npm_config_electron_${setting.toLowerCase()}`, `NPM_CONFIG_ELECTRON_${snake.toUpperCase()}`, `npm_config_electron_${snake}`,
      `npm_package_config_electron_${setting}`, `npm_package_config_electron_${snake}`, `ELECTRON_${snake.toUpperCase()}`]
  }
  /** `fn` with none of those names set except `vars`; the environment is restored afterwards. */
  const withElectronGetEnv = async <T,>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    for (const name of ELECTRON_GET_SETTINGS.flatMap(spellings)) vi.stubEnv(name, undefined)
    for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value)
    try {
      return await fn()
    } finally {
      vi.unstubAllEnvs()
    }
  }

  it('the staged electron package must be ELECTRON_VERSION and list the zip for the arch with a SHA-256', () => {
    const checksums = { 'electron-v45.4.1-darwin-arm64.zip': A, 'electron-v45.4.1-darwin-x64.zip': 'b'.repeat(64), 'electron-v45.4.1-linux-x64.zip': 'c'.repeat(64) }
    expect(electronChecksums({ pkg: PKG, checksums, electronVersion: '45.4.1', arch: 'arm64' })).toEqual({ 'electron-v45.4.1-darwin-arm64.zip': A })
    expect(electronChecksums({ pkg: PKG, checksums, electronVersion: '45.4.1', arch: 'x64' })).toEqual({ 'electron-v45.4.1-darwin-x64.zip': 'b'.repeat(64) })
    expect(() => electronChecksums({ pkg: { name: 'electron', version: '45.4.2' }, checksums, electronVersion: '45.4.1', arch: 'arm64' })).toThrow(/node_modules\/electron is 45\.4\.2; this build pins Electron 45\.4\.1/)
    expect(() => electronChecksums({ pkg: { name: 'other', version: '45.4.1' }, checksums, electronVersion: '45.4.1', arch: 'arm64' })).toThrow(/not the electron package/)
    expect(() => electronChecksums({ pkg: undefined, checksums, electronVersion: '45.4.1', arch: 'arm64' })).toThrow(/pins Electron/)
    for (const bad of [{}, { 'electron-v45.4.1-darwin-arm64.zip': 'A'.repeat(64) }, { 'electron-v45.4.1-darwin-arm64.zip': 'a'.repeat(63) },
      { 'electron-v45.4.1-darwin-arm64.zip': 1 }, Object.create({ 'electron-v45.4.1-darwin-arm64.zip': A }), null, []]) {
      expect(() => electronChecksums({ pkg: PKG, checksums: bad, electronVersion: '45.4.1', arch: 'arm64' }), JSON.stringify(bad)).toThrow(/lists no SHA-256 for electron-v45\.4\.1-darwin-arm64\.zip/)
    }
  })

  it('read from the staged source\'s node_modules/electron: regular files inside it only', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-electron-')))
    try {
      const src = path.join(dir, 'src')
      const electron = path.join(src, 'node_modules', 'electron')
      fs.mkdirSync(electron, { recursive: true })
      fs.writeFileSync(path.join(electron, 'package.json'), JSON.stringify(PKG))
      fs.writeFileSync(path.join(electron, 'checksums.json'), JSON.stringify({ 'electron-v45.4.1-darwin-arm64.zip': A }))
      expect(stagedElectronChecksums(src, '45.4.1', 'arm64')).toEqual({ 'electron-v45.4.1-darwin-arm64.zip': A })
      expect(() => stagedElectronChecksums(src, '45.4.1', 'x64')).toThrow(/lists no SHA-256 for electron-v45\.4\.1-darwin-x64\.zip/)

      fs.writeFileSync(path.join(dir, 'elsewhere.json'), JSON.stringify({ 'electron-v45.4.1-darwin-x64.zip': A }))
      fs.rmSync(path.join(electron, 'checksums.json'))
      expect(() => stagedElectronChecksums(src, '45.4.1', 'arm64')).toThrow(/checksums\.json is not a regular file of the staged source/)
      fs.symlinkSync(path.join(dir, 'elsewhere.json'), path.join(electron, 'checksums.json'))
      expect(() => stagedElectronChecksums(src, '45.4.1', 'x64')).toThrow(/checksums\.json is not a regular file of the staged source/)
      // A linked package directory resolves outside the staged source.
      fs.rmSync(path.join(src, 'node_modules'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'outside', 'electron'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'outside', 'electron', 'package.json'), JSON.stringify(PKG))
      fs.writeFileSync(path.join(dir, 'outside', 'electron', 'checksums.json'), JSON.stringify({ 'electron-v45.4.1-darwin-arm64.zip': A }))
      fs.symlinkSync(path.join(dir, 'outside'), path.join(src, 'node_modules'))
      expect(() => stagedElectronChecksums(src, '45.4.1', 'arm64')).toThrow(/package\.json is not a regular file of the staged source/)
      fs.rmSync(path.join(src, 'node_modules'))
      fs.mkdirSync(electron, { recursive: true })
      fs.writeFileSync(path.join(electron, 'package.json'), '{')
      expect(() => stagedElectronChecksums(src, '45.4.1', 'arm64')).toThrow(/node_modules\/electron\/package\.json: /)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the lockfile\'s electron is ELECTRON_VERSION and pins both darwin zips', () => {
    const lock = JSON.parse(fs.readFileSync(path.resolve('package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> }
    expect(lock.packages['node_modules/electron']?.version).toBe(ELECTRON_VERSION)
    const pkg = JSON.parse(fs.readFileSync(path.resolve('node_modules', 'electron', 'package.json'), 'utf8')) as unknown
    const checksums = JSON.parse(fs.readFileSync(path.resolve('node_modules', 'electron', 'checksums.json'), 'utf8')) as unknown
    for (const arch of ['arm64', 'x64']) {
      expect(Object.keys(electronChecksums({ pkg, checksums, electronVersion: ELECTRON_VERSION, arch }))).toEqual([`electron-v${ELECTRON_VERSION}-darwin-${arch}.zip`])
    }
  })

  it('build-app.mjs refuses @electron/get settings first, reads the pin before building, and packages the zip it checked', () => {
    const text = fs.readFileSync(path.resolve('scripts', 'build-app.mjs'), 'utf8')
    const build = text.slice(text.indexOf('export async function buildApp('))
    // The settings are refused before the source is staged; the pin is read before step 2 (the helper build).
    expect(build.indexOf('checkElectronDownloadSettings(process.env)')).toBeGreaterThan(0)
    expect(build.indexOf('checkElectronDownloadSettings(process.env)')).toBeLessThan(build.indexOf('prepareSource(state)'))
    expect(build.indexOf('stagedElectronChecksums(src, electronVersion, arch)')).toBeGreaterThan(0)
    expect(build.indexOf('stagedElectronChecksums(src, electronVersion, arch)')).toBeLessThan(build.indexOf("'build.sh'), '--release', '--out', helperDir]"))
    expect(build).toContain('checksums: electronZips[arch]')
    // packager gets the zip fetchElectronZip hashed, and no download options.
    const pack = text.slice(text.indexOf('async function packageApp('), text.indexOf('async function fuseAndSign('))
    expect(pack).toContain("const electronZipDir = await fetchElectronZip({ src, electronVersion, arch, checksums, dir: path.join(stage, 'electron-zip') })")
    expect(pack.indexOf('fetchElectronZip(')).toBeLessThan(pack.indexOf('await packager({'))
    expect(pack).toMatch(/await packager\(\{[^}]*\n\s+electronZipDir,\n/)
    expect(pack).not.toContain('download:')
    const fetch = text.slice(text.indexOf('export async function fetchElectronZip('), text.indexOf('async function packageApp('))
    expect(fetch.indexOf('checkElectronDownloadSettings(process.env)')).toBeGreaterThan(0)
    expect(fetch.indexOf('checkElectronDownloadSettings(process.env)')).toBeLessThan(fetch.indexOf('downloadArtifact('))
  })

  it('@electron/packager and @electron/get: a pinned zip is checked downloaded or cached, from any mirror; a version before 1.3.2 is not checked', async () => {
    const { downloadArtifact } = await import('@electron/get')
    const { packager } = await import('@electron/packager')
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-electron-get-')))
    // None of @electron/get's settings from this machine's environment.
    for (const name of ELECTRON_GET_SETTINGS.flatMap(spellings)) vi.stubEnv(name, undefined)
    try {
      const zip = 'electron-v45.4.1-darwin-arm64.zip'
      const genuine = Buffer.from('the genuine zip')
      const tampered = Buffer.from('a tampered zip')
      const hex = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
      // No network: a downloader serving `zipContent` for the zip and a SHASUMS256.txt that matches it (whoever controls
      // the zip's source controls that file too).
      const urls: string[] = []
      const downloader = (zipContent: Buffer) => ({
        async download(url: string, target: string) {
          urls.push(url)
          fs.writeFileSync(target, url.endsWith('/SHASUMS256.txt') ? `${hex(zipContent)} *${zip}\n` : zipContent)
        },
      })
      const get = (opts: Record<string, unknown>) => downloadArtifact({ version: '45.4.1', platform: 'darwin', arch: 'arm64', artifactName: 'electron', ...opts } as never)
        .then(file => fs.readFileSync(file, 'utf8'), (e: Error) => `rejected: ${e.message}`)
      const checksums = { [zip]: hex(genuine) }

      // Without the pin, the source's own SHASUMS256.txt vouches for a tampered zip; with it, the zip is refused.
      expect(await get({ cacheRoot: path.join(dir, 'c0'), downloader: downloader(tampered) })).toBe('a tampered zip')
      expect(await get({ cacheRoot: path.join(dir, 'c1'), downloader: downloader(tampered), checksums })).toMatch(/^rejected: .*did not match expected checksum/)
      expect(await get({ cacheRoot: path.join(dir, 'c1'), downloader: downloader(tampered), checksums, mirrorOptions: { mirror: 'https://mirror.invalid/' } }))
        .toMatch(/^rejected: .*did not match expected checksum/)
      expect(await get({ cacheRoot: path.join(dir, 'c1'), downloader: downloader(genuine), checksums, mirrorOptions: { customVersion: '44.0.0' } }))
        .toMatch(/^rejected: .*electron-v44\.0\.0-darwin-arm64\.zip/)
      // @electron/get checks no checksum before 1.3.2, so another version can bring any zip: why the build refuses
      // ELECTRON_CUSTOM_VERSION and its other forms, and hashes the zip itself (fetchElectronZip).
      for (const customVersion of ['1.3.1', '1.0.0']) {
        expect(await get({ cacheRoot: path.join(dir, 'c3'), downloader: downloader(tampered), checksums, mirrorOptions: { customVersion } })).toBe('a tampered zip')
      }
      urls.length = 0
      expect(await get({ cacheRoot: path.join(dir, 'c1'), downloader: downloader(genuine), checksums })).toBe('the genuine zip')
      expect(urls.some(u => u.endsWith('/SHASUMS256.txt')), 'no SHASUMS256.txt is fetched').toBe(false)

      // The cache: the genuine zip is served from it; a zip changed in the cache is checked, downloaded again and refused.
      urls.length = 0
      expect(await get({ cacheRoot: path.join(dir, 'c1'), downloader: downloader(tampered), checksums })).toBe('the genuine zip')
      expect(urls).toEqual([])
      const [cached] = fs.readdirSync(path.join(dir, 'c1')).map(d => path.join(dir, 'c1', d, zip)).filter(f => fs.existsSync(f))
      fs.writeFileSync(cached!, tampered)
      expect(await get({ cacheRoot: path.join(dir, 'c1'), downloader: downloader(tampered), checksums })).toMatch(/^rejected: .*did not match expected checksum/)
      expect(urls).toHaveLength(1)

      // packager 20.3.0 with electronZipDir unpacks the zip found there and downloads nothing.
      const app = path.join(dir, 'app')
      fs.mkdirSync(app)
      fs.writeFileSync(path.join(app, 'package.json'), '{"name":"x","version":"1.0.0","main":"main.js"}')
      fs.writeFileSync(path.join(app, 'main.js'), '')
      const zipDir = path.join(dir, 'zips')
      fs.mkdirSync(zipDir)
      const pack = () => packager({ dir: app, out: path.join(dir, 'out'), tmpdir: path.join(dir, 'tmp'), platform: 'darwin', arch: 'arm64', electronVersion: '45.4.1',
        quiet: true, electronZipDir: zipDir, download: { cacheRoot: path.join(dir, 'c2'), downloader: downloader(genuine) } } as never)
        .then(() => 'packaged', (e: Error) => `rejected: ${e.message}`)
      urls.length = 0
      expect(await pack()).toBe(`rejected: The specified Electron ZIP file does not exist: ${path.join(zipDir, zip)}`)
      fs.writeFileSync(path.join(zipDir, zip), 'not a zip')
      expect(await pack()).toMatch(new RegExp(`^rejected: failed to read archive '${path.join(zipDir, zip).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`))
      expect(urls).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fetchElectronZip: the pinned zip, downloaded or cached, copied and hashed by the build; anything else fails', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-electron-zip-')))
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const zip = 'electron-v45.4.1-darwin-arm64.zip'
      const genuine = Buffer.from('the genuine zip')
      const tampered = Buffer.from('a tampered zip')
      const hex = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex')
      const urls: string[] = []
      // No network: the zip's source serves `zipContent` and a SHASUMS256.txt that matches it.
      const downloader = (zipContent: Buffer) => ({
        async download(url: string, target: string) {
          urls.push(url)
          fs.writeFileSync(target, url.endsWith('/SHASUMS256.txt') ? `${hex(zipContent)} *${path.basename(url)}\n` : zipContent)
        },
      })
      const checksums = { [zip]: hex(genuine) }
      const out = path.join(dir, 'electron-zip')
      // The repository stands in for the staged source: @electron/get as its @electron/packager resolves it.
      const fetchZip = (zipContent: Buffer, get: Record<string, unknown> = {}, env: Record<string, string> = {}) => withElectronGetEnv(env, () => (fetchElectronZip({
        src: fs.realpathSync(path.resolve('.')), electronVersion: '45.4.1', arch: 'arm64', checksums, dir: out,
        get: { cacheRoot: path.join(dir, 'cache'), downloader: downloader(zipContent), ...get },
      }) as Promise<string>).then(d => fs.readdirSync(d).map(f => `${f}: ${fs.readFileSync(path.join(d, f), 'utf8')}`), (e: Error) => `rejected: ${e.message}`))

      // The genuine zip: downloaded once, then from the cache; the copy packager gets is the only file in `dir`.
      expect(await fetchZip(genuine)).toEqual([`${zip}: the genuine zip`])
      expect(urls).toEqual([`https://github.com/electron/electron/releases/download/v45.4.1/${zip}`])
      expect(await fetchZip(tampered)).toEqual([`${zip}: the genuine zip`])
      expect(urls).toHaveLength(1)

      // A tampered zip, with a SHASUMS256.txt from its source that vouches for it: @electron/get refuses it.
      expect(await fetchZip(tampered, { cacheRoot: path.join(dir, 'cache2') })).toMatch(/^rejected: .*did not match expected checksum/)
      // Another version before 1.3.2 (here through the options, which the build never sets): @electron/get checks
      // nothing and returns the tampered zip; the build's own hash refuses it.
      urls.length = 0
      expect(await fetchZip(tampered, { cacheRoot: path.join(dir, 'cache3'), mirrorOptions: { customVersion: '1.0.0' } }))
        .toBe(`rejected: ${zip}: SHA-256 ${hex(tampered)}, but node_modules/electron/checksums.json pins ${hex(genuine)}`)
      expect(urls).toEqual(['https://github.com/electron/electron/releases/download/v1.0.0/electron-v1.0.0-darwin-arm64.zip'])

      // The same through the environment, in its own or npm's forms (.npmrc, package.json "config"): refused before any download.
      for (const name of ['ELECTRON_CUSTOM_VERSION', 'npm_config_electron_custom_version', 'npm_package_config_electron_customVersion']) {
        urls.length = 0
        expect(await fetchZip(tampered, { cacheRoot: path.join(dir, 'cache4') }, { [name]: '1.0.0' }))
          .toMatch(new RegExp(`^rejected: ${name} set: @electron/get would fetch another Electron version`))
        expect(urls).toEqual([])
      }
      // A mirror only moves the download.
      urls.length = 0
      const mirror = { ELECTRON_MIRROR: 'https://mirror.invalid/' }
      expect(await fetchZip(genuine, { cacheRoot: path.join(dir, 'cache5') }, mirror)).toEqual([`${zip}: the genuine zip`])
      expect(await fetchZip(tampered, { cacheRoot: path.join(dir, 'cache6') }, mirror)).toMatch(/^rejected: .*did not match expected checksum/)
      expect(urls).toEqual([`https://mirror.invalid/v45.4.1/${zip}`, `https://mirror.invalid/v45.4.1/${zip}`])
      expect(logged.mock.calls).toEqual(Array.from({ length: 3 }, () => [`== ${zip}: SHA-256 ${hex(genuine)}, as pinned`]))
    } finally {
      logged.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the @electron/get settings: another version, path, file or nightly mirror refused in every form it reads; a mirror or proxy noted', async () => {
    // Every name @electron/get's mirrorVar reads, found by setting it and watching @electron/get act on it.
    const { getArtifactRemoteURL, getArtifactVersion } = await import(pathToFileURL(path.resolve('node_modules', '@electron', 'get', 'dist', 'artifact-utils.js')).href) as {
      getArtifactRemoteURL: (d: Record<string, unknown>) => Promise<string>, getArtifactVersion: (d: Record<string, unknown>) => string
    }
    const details = (version: string) => ({ version, artifactName: 'electron', platform: 'darwin', arch: 'arm64', mirrorOptions: {} })
    const effect: Record<string, [string, () => Promise<boolean>]> = {
      mirror: ['https://m.invalid/', async () => (await getArtifactRemoteURL(details('v45.4.1'))).startsWith('https://m.invalid/')],
      nightlyMirror: ['https://n.invalid/', async () => (await getArtifactRemoteURL(details('v45.0.0-nightly.20260101'))).startsWith('https://n.invalid/')],
      customDir: ['d', async () => (await getArtifactRemoteURL(details('v45.4.1'))).endsWith('/d/electron-v45.4.1-darwin-arm64.zip')],
      customFilename: ['f.zip', async () => (await getArtifactRemoteURL(details('v45.4.1'))).endsWith('/v45.4.1/f.zip')],
      customVersion: ['1.0.0', async () => getArtifactVersion(details('45.4.1')) === 'v1.0.0'],
    }
    expect(Object.keys(effect)).toEqual(ELECTRON_GET_SETTINGS)
    for (const [setting, [value, acts]] of Object.entries(effect)) {
      for (const name of spellings(setting)) {
        expect(await withElectronGetEnv({}, acts), `${name} unset`).toBe(false)
        expect(await withElectronGetEnv({ [name]: value }, acts), `@electron/get reads ${name}`).toBe(true)
        expect(electronDownloadSettings({ [name]: value }), name).toEqual(setting === 'mirror' ? { refused: [], noted: [name] } : { refused: [name], noted: [] })
      }
    }

    expect(electronDownloadSettings({
      ELECTRON_MIRROR: 'https://m.example/', NPM_CONFIG_ELECTRON_MIRROR: 'x', ELECTRON_GET_USE_PROXY: '1', ELECTRON_CUSTOM_VERSION: '', npm_config_electron_custom_dir: 'x',
      ELECTRON_RUN_AS_NODE: '1', ELECTRON_MIRRORS: 'x', ELECTRON_CACHE: '/tmp', electron_config_cache: '/tmp', LOCKET_UPDATE_FEED: 'x', ELECTRON_CUSTOM_VERSION_X: 'x',
    })).toEqual({ refused: ['ELECTRON_CUSTOM_VERSION', 'npm_config_electron_custom_dir'], noted: ['ELECTRON_GET_USE_PROXY', 'ELECTRON_MIRROR', 'NPM_CONFIG_ELECTRON_MIRROR'] })
    expect(electronDownloadSettings({ ELECTRON_MIRROR: '', ELECTRON_GET_USE_PROXY: '', PATH: '/usr/bin' })).toEqual({ refused: [], noted: [] })

    expect(checkElectronDownloadSettings({ ELECTRON_MIRROR: 'https://m.example/', PATH: '/usr/bin' })).toEqual(['ELECTRON_MIRROR'])
    expect(() => checkElectronDownloadSettings({ ELECTRON_MIRROR: 'https://m.example/', ELECTRON_CUSTOM_VERSION: '1.0.0', npm_package_config_electron_customDir: 'x' }))
      .toThrow(/^ELECTRON_CUSTOM_VERSION, npm_package_config_electron_customDir set: @electron\/get would fetch another Electron version, path or file/)
  })
})

describe('signing', () => {
  it('codesign argv: the hardened runtime unless turned off, --timestamp only with a real identity', () => {
    expect(codesignArgs({ identity: '-', file: '/a/b' })).toEqual(['--force', '--sign', '-', '--options', 'runtime', '/a/b'])
    expect(codesignArgs({ identity: '-', runtime: false, file: '/a/b' })).toEqual(['--force', '--sign', '-', '/a/b'])
    expect(codesignArgs({ identity: 'Developer ID Application: X', identifier: 'com.locket.node', entitlements: '/e.plist', file: '/n' }))
      .toEqual(['--force', '--sign', 'Developer ID Application: X', '--options', 'runtime', '--timestamp', '--identifier', 'com.locket.node', '--entitlements', '/e.plist', '/n'])
  })

  it('TEAM comes from the helper build: a Team ID or nil, nothing else', () => {
    expect(teamFromSwift('enum SigningTeam {\n    static let team: String? = "ABCDE12345"\n}\n')).toBe('ABCDE12345')
    expect(teamFromSwift('enum SigningTeam {\n    static let team: String? = nil\n}\n')).toBeNull()
    expect(() => teamFromSwift('static let team: String? = "abc"')).toThrow()
    expect(() => teamFromSwift('')).toThrow()
  })

  it('stamps every packaged CLI and pins the same team as the helper for signed releases', () => {
    const source = fs.readFileSync(path.resolve('src', 'native', 'signing.ts'), 'utf8')
    expect(source).toContain('export const SIGNING_TEAM: string | null = null')
    expect(source).toContain('export const PACKAGED = false')
    const js = [SIGNING_LINE, PACKAGE_LINE].join('\n')
    for (const team of ['ABCDE12345', null]) {
      const result = withTeam(js, team)
      expect(compiledTeam(result)).toBe(team)
      expect(result).toContain('export const PACKAGED = true;')
      expect(() => withTeam(js + PACKAGE_LINE, team)).toThrow(/exactly one/)
      expect(() => withTeam(SIGNING_LINE, team)).toThrow(/exactly one/)
      expect(() => withTeam(js + SIGNING_LINE, team)).toThrow(/exactly one/)
    }
    expect(() => withTeam(js, 'abcde12345')).toThrow()
    expect(compiledTeam('export const SIGNING_TEAM = undefined;')).toBeUndefined()
  })
})

describe('the expected bundle (§3, §7.2)', () => {
  it('identifiers and entitlements per place; nothing elsewhere', () => {
    expect(expectedCode('Contents/MacOS/Locket', 'arm64')).toEqual({ identifier: 'com.locket.app', entitlements: JIT, electron: true })
    expect(expectedCode('Contents/Helpers/node', 'arm64')).toEqual({ identifier: 'com.locket.node', entitlements: JIT, electron: false })
    expect(expectedCode('Contents/Helpers/node', 'x64')).toEqual({ identifier: 'com.locket.node', entitlements: NODE_ENTITLEMENTS.x64, electron: false })
    expect(expectedCode('Contents/Helpers/node', 'universal')?.entitlements, 'no set for another arch').toBeNull()
    expect(expectedCode('Contents/Helpers/locket-helper', 'arm64')).toEqual({ identifier: 'com.locket.helper', entitlements: {}, electron: false })
    expect(expectedCode('Contents/Resources/addon/activation.node', 'x64')).toEqual({ identifier: 'com.locket.app.activation', entitlements: {}, electron: true })
    for (const s of ['', ' (GPU)', ' (Plugin)', ' (Renderer)']) {
      expect(expectedCode(`Contents/Frameworks/Locket Helper${s}.app/Contents/MacOS/Locket Helper${s}`, 'x64'))
        .toEqual({ identifier: 'com.locket.app.helper', entitlements: JIT, electron: true })
    }
    expect(expectedCode('Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libEGL.dylib', 'arm64')).toEqual({ identifier: null, entitlements: {}, electron: true })
    expect(expectedCode('Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt', 'arm64')).toEqual({ identifier: null, entitlements: {}, electron: true })
    for (const rel of ['Contents/Resources/cli/node_modules/x/build/x.node', 'Contents/Resources/x.dylib', 'Contents/MacOS/Electron',
      'Contents/Frameworks/Other.framework/Versions/A/Other', 'Contents/Frameworks/Locket Helper (EH).app/Contents/MacOS/Locket Helper (EH)',
      'Contents/Helpers/other', 'Contents/Library/LoginItems/x.app/Contents/MacOS/x']) {
      expect(expectedCode(rel, 'arm64'), rel).toBeNull()
    }
    expect(JIT).toEqual({ 'com.apple.security.cs.allow-jit': true })
  })

  it('the entitlement files: allow-jit; the x64 node also allow-unsigned-executable-memory; no helper entitlements file', () => {
    expect(plist(path.resolve('packaging', 'entitlements', 'app.plist'))).toEqual(JIT)
    expect(plist(path.resolve('packaging', 'entitlements', 'node.plist'))).toEqual(NODE_ENTITLEMENTS.arm64)
    expect(plist(path.resolve('packaging', 'entitlements', 'node-x64.plist'))).toEqual(NODE_ENTITLEMENTS.x64)
    expect(NODE_ENTITLEMENTS.x64).toEqual({ 'com.apple.security.cs.allow-jit': true, 'com.apple.security.cs.allow-unsigned-executable-memory': true })
    expect(fs.existsSync(path.resolve('packaging', 'entitlements', 'helper.plist'))).toBe(false)
  })

  it('the fuses of §7.2', () => {
    expect(EXPECTED_FUSES).toEqual({
      RunAsNode: false, EnableNodeOptionsEnvironmentVariable: false, EnableNodeCliInspectArguments: false,
      EnableEmbeddedAsarIntegrityValidation: true, OnlyLoadAppFromAsar: true, GrantFileProtocolExtraPrivileges: false,
    })
  })

  it('app.asar holds the main process, both preloads and the pages of contracts.ts APP_FILES', async () => {
    const { APP_FILES } = await import('../src/app/contracts.js')
    for (const f of Object.keys(APP_FILES)) expect(ASAR_FILES).toContain(`/web${f}`)
    expect(ASAR_FILES).toEqual(expect.arrayContaining(['/package.json', '/main/main.mjs', '/preload/bridge.cjs', '/preload/sheet.cjs']))
  })

  it('Node: the pinned v24.22.3, a 64-hex checksum per arch', () => {
    expect(NODE_VERSION).toBe('v24.22.3')
    expect(Object.keys(NODE_SHA256).sort()).toEqual(['arm64', 'x64'])
    for (const h of Object.values(NODE_SHA256)) expect(h).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('build-app.mjs: the source is a commit, or a tree recorded as dirty', () => {
  // A scratch repository with the layout the build reads; git runs with no global or system configuration.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const write = (root: string, rel: string, text: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text, { mode })
    fs.chmodSync(path.join(root, rel), mode)
  }
  const scratchRepo = (dir: string): string => {
    const root = path.join(dir, 'repo')
    fs.mkdirSync(root)
    git(root, 'init', '-q', '-b', 'main')
    write(root, '.gitignore', 'node_modules/\nnative/helper/Sources/SigningTeam.swift\nnative/helper/.build/\n')
    write(root, 'package.json', '{"name":"x","version":"1.0.0"}\n')
    write(root, 'package-lock.json', '{}\n')
    write(root, 'tsconfig.json', '{}\n')
    write(root, 'src/a.ts', 'export const a = 1\n')
    write(root, 'scripts/x.mjs', 'export {}\n')
    write(root, 'packaging/bin/locket', '#!/bin/sh\n', 0o755)
    write(root, 'native/helper/build.sh', '#!/bin/bash\n', 0o755)
    write(root, 'native/helper/Sources/A.swift', 'let a = 1\n')
    write(root, 'native/window/W.swift', 'let w = 1\n')
    write(root, 'README.md', 'x\n')
    git(root, 'add', '-A')
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'x')
    return root
  }
  const staged = (root: string, state: unknown) => {
    const out = fs.mkdtempSync(path.join(path.dirname(root), 'stage-'))
    return { files: stageSource(root, out, state) as string[], dir: out }
  }
  const CLEAN = ['native/helper/Sources/A.swift', 'native/helper/build.sh', 'package-lock.json', 'package.json', 'packaging/bin/locket', 'scripts/x.mjs', 'src/a.ts', 'tsconfig.json']

  it('a clean tree: exactly the commit\'s files under SOURCE_PATHS (no ignored file, nothing else), checked blob by blob', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-source-')))
    try {
      const root = scratchRepo(dir)
      write(root, 'native/helper/Sources/SigningTeam.swift', 'enum SigningTeam {}\n')
      write(root, 'node_modules/x/index.js', 'module.exports = 1\n')
      write(root, 'README.md', 'changed\n')
      const state = sourceState(root)
      expect(state).toEqual({ commit: git(root, 'rev-parse', 'HEAD').trim(), dirty: false, changes: [] })
      const { files, dir: out } = staged(root, state)
      expect(files).toEqual(CLEAN)
      expect(fs.statSync(path.join(out, 'native/helper/build.sh')).mode & 0o777).toBe(0o755)
      expect(fs.statSync(path.join(out, 'src/a.ts')).mode & 0o777).toBe(0o644)
      expect(fs.existsSync(path.join(out, 'native/helper/Sources/SigningTeam.swift'))).toBe(false)

      // git status can be told to look away (assume-unchanged): the blob check still sees the change.
      git(root, 'update-index', '--assume-unchanged', 'src/a.ts')
      write(root, 'src/a.ts', 'export const a = 2\n')
      expect(sourceState(root).dirty).toBe(false)
      expect(() => staged(root, sourceState(root))).toThrow(/staged source is not .*src\/a\.ts \(content\)/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an untracked Swift file, a change elsewhere in native/ or a deletion: dirty, refused without --allow-dirty, then built as the tree is', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-source-')))
    try {
      const root = scratchRepo(dir)
      write(root, 'native/helper/Sources/Experiment.swift', 'let e = 1\n')
      let state = sourceState(root)
      expect(state).toMatchObject({ dirty: true, changes: ['?? native/helper/Sources/Experiment.swift'] })
      expect(() => checkSource(state, parseArgs(['--identity', 'Developer ID Application: X (ABCDE12345)'], {}))).toThrow(/Experiment\.swift/)
      fs.rmSync(path.join(root, 'native/helper/Sources/Experiment.swift'))

      write(root, 'native/window/W.swift', 'let w = 2\n')
      expect(sourceState(root)).toMatchObject({ dirty: true, changes: [' M native/window/W.swift'] })
      git(root, 'checkout', '-q', '--', 'native/window/W.swift')
      expect(sourceState(root).dirty).toBe(false)

      write(root, 'native/helper/Sources/Experiment.swift', 'let e = 1\n')
      write(root, 'src/a.ts', 'export const a = 3\n')
      fs.rmSync(path.join(root, 'scripts/x.mjs'))
      state = sourceState(root)
      expect(state.changes.sort()).toEqual([' D scripts/x.mjs', ' M src/a.ts', '?? native/helper/Sources/Experiment.swift'])
      const { files, dir: out } = staged(root, state)
      expect(files).toEqual(['native/helper/Sources/A.swift', 'native/helper/Sources/Experiment.swift', 'native/helper/build.sh', 'package-lock.json', 'package.json', 'packaging/bin/locket', 'src/a.ts', 'tsconfig.json'])
      expect(fs.readFileSync(path.join(out, 'src/a.ts'), 'utf8')).toBe('export const a = 3\n')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a link in the source fails the build; not a checkout fails; no node_modules may sit above the staged source', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-source-')))
    try {
      const root = scratchRepo(dir)
      fs.symlinkSync('/etc/passwd', path.join(root, 'src', 'link.ts'))
      git(root, 'add', 'src/link.ts')
      expect(() => staged(root, sourceState(root))).toThrow(/src\/link\.ts: a link/)
      fs.mkdirSync(path.join(dir, 'plain'))
      expect(() => sourceState(path.join(dir, 'plain'))).toThrow(/not the top of its git checkout|not a git checkout/)
      fs.mkdirSync(path.join(dir, 'node_modules'))
      fs.mkdirSync(path.join(dir, 'a', 'stage'), { recursive: true })
      expect(() => checkNoNodeModulesAbove(path.join(dir, 'a', 'stage'))).toThrow(/node_modules is above the staged source/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-source-')))
    try {
      expect(() => checkNoNodeModulesAbove(outside)).not.toThrow()
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('build-info.json: the commit, the dirty flag and its changes, the lockfile, the Electron pin, the update feed, the signer and the archives\' SHA-256', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-info-')))
    try {
      const zip = path.join(dir, 'Locket-1.0.0-darwin-arm64.zip')
      fs.writeFileSync(zip, 'zip')
      const electronZip = { 'electron-v45.4.1-darwin-arm64.zip': 'e'.repeat(64) }
      const base = { o: parseArgs(['--allow-ad-hoc'], {}), team: null, arch: 'arm64', version: '1.0.0', electronVersion: '45.4.1', electronZip, lockfile: 'f'.repeat(64), cdhash: 'c'.repeat(40), files: { zip }, notarized: false }
      const clean = buildInfo({ ...base, state: { commit: 'a'.repeat(40), dirty: false, changes: [] } })
      expect(clean).toEqual({
        name: 'Locket', version: '1.0.0', arch: 'arm64', commit: 'a'.repeat(40), dirty: false, packageLock: { sha256: 'f'.repeat(64) },
        node: NODE_VERSION, electron: '45.4.1', electronZip: { file: 'electron-v45.4.1-darwin-arm64.zip', sha256: 'e'.repeat(64) },
        updateFeed: { url: 'https://update.electronjs.org/Standlc/locket/darwin-arm64/1.0.0', overridden: false },
        identity: 'ad hoc', team: null, notarized: false, app: { cdhash: 'c'.repeat(40) },
        archives: { zip: { file: 'Locket-1.0.0-darwin-arm64.zip', sha256: crypto.createHash('sha256').update('zip').digest('hex') } },
      })
      const dirty = buildInfo({ ...base, state: { commit: 'a'.repeat(40), dirty: true, changes: [' M src/a.ts'] } })
      expect(dirty).toMatchObject({ dirty: true, changes: [' M src/a.ts'], dirtyAllowedBy: '--allow-ad-hoc' })
      const fed = buildInfo({ ...base, o: parseArgs(['--allow-ad-hoc'], { LOCKET_UPDATE_FEED: 'https://feed.example/a' }), state: { commit: 'a'.repeat(40), dirty: false, changes: [] } })
      expect(fed.updateFeed).toEqual({ url: 'https://feed.example/a', overridden: true, from: 'LOCKET_UPDATE_FEED' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('verify-app.mjs: the app in the archives is a real directory, alone at the top', () => {
  it.each(['arm64', 'x64'])('discovers the %s update ZIP and first-install DMG by name', arch => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locket-archives-'))
    try {
      const app = path.join(dir, 'Locket.app')
      const zip = path.join(dir, `Locket-1.2.3-darwin-${arch}.zip`)
      const dmg = path.join(dir, `Locket-1.2.3-${arch}.dmg`)
      fs.writeFileSync(zip, '')
      fs.writeFileSync(dmg, '')
      expect(archivesNextTo(app, '1.2.3', arch)).toEqual({ zip, dmg })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  /** A scratch bundle signed ad hoc (a copy of /usr/bin/true as its executable), so codesign and cdhashOf work on it. */
  const scratchApp = (dir: string): string => {
    const app = path.join(dir, 'built', 'Locket.app')
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true })
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key>',
      '<string>com.locket.test.archive</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>', '',
    ].join('\n'))
    fs.copyFileSync('/usr/bin/true', path.join(app, 'Contents', 'MacOS', 'x'))
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app], { stdio: 'ignore' })
    return app
  }
  /** A zip of `root`'s entries (zip -y: links stored as links), as a hand-made or changed archives() would write it. */
  const zipOf = (root: string, zip: string): string => {
    execFileSync('/usr/bin/zip', ['-q', '-y', '-r', zip, ...fs.readdirSync(root)], { cwd: root })
    return zip
  }
  const verifyZip = (app: string, zip: string): { failed: number, lines: string[] } => {
    const lines: string[] = []
    const c = new Checks((line: string) => lines.push(line))
    verifyArchives(c, app, { dmg: null, zip }, null)
    return { failed: c.failed, lines }
  }

  it('the zip: the build passes; a link named Locket.app to the built app, or another entry beside it, fails', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-archive-')))
    try {
      const app = scratchApp(dir)
      const good = path.join(dir, 'good.zip')
      execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, good])
      expect(verifyZip(app, good)).toMatchObject({ failed: 0 })

      // codesign --verify and cdhashOf follow the link to the built app, so only an lstat of the entry tells.
      const linkRoot = path.join(dir, 'link-root')
      fs.mkdirSync(linkRoot)
      fs.symlinkSync(app, path.join(linkRoot, 'Locket.app'))
      const linked = verifyZip(app, zipOf(linkRoot, path.join(dir, 'link.zip')))
      expect(linked.failed).toBeGreaterThan(0)
      expect(linked.lines.join('\n')).toMatch(/FAIL link\.zip: the top level is exactly Locket\.app, a directory/)

      const extraRoot = path.join(dir, 'extra-root')
      fs.mkdirSync(extraRoot)
      execFileSync('/usr/bin/ditto', [app, path.join(extraRoot, 'Locket.app')])
      fs.writeFileSync(path.join(extraRoot, 'README'), 'x')
      const extra = verifyZip(app, zipOf(extraRoot, path.join(dir, 'extra.zip')))
      expect(extra.lines.filter(l => l.startsWith('FAIL'))).toEqual([expect.stringMatching(/^FAIL extra\.zip: the top level is exactly Locket\.app/)])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('checks the dmg app, Applications link and Finder layout at the mount point', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-archive-')))
    try {
      const make = (name: string, entries: Record<string, 'dir' | 'file' | string>): string => {
        const root = path.join(dir, name)
        fs.mkdirSync(root)
        for (const [entry, kind] of Object.entries(entries)) {
          if (kind === 'dir') fs.mkdirSync(path.join(root, entry))
          else if (kind === 'file' || kind === 'empty') fs.writeFileSync(path.join(root, entry), kind === 'empty' ? '' : 'x')
          else fs.symlinkSync(kind, path.join(root, entry))
        }
        return root
      }
      fs.mkdirSync(path.join(dir, 'elsewhere.app'))
      const layout = { '.DS_Store': 'file', '.background.tiff': 'file' }
      expect(archiveRootFailures(make('ok', { ...layout, 'Locket.app': 'dir', Applications: '/Applications' }), 'dmg')).toEqual([])
      expect(archiveRootFailures(make('ok-zip', { 'Locket.app': 'dir' }), 'zip')).toEqual([])
      const plain = make('no-layout', { 'Locket.app': 'dir', Applications: '/Applications' })
      expect(archiveRootFailures(plain, 'dmg')).not.toEqual([])
      for (const [name, entries, kind] of [
        ['link', { 'Locket.app': path.join(dir, 'elsewhere.app'), Applications: '/Applications' }, 'dmg'],
        ['dangling', { 'Locket.app': '/nonexistent/Locket.app', Applications: '/Applications' }, 'dmg'],
        ['file', { 'Locket.app': 'file', Applications: '/Applications' }, 'dmg'],
        ['missing', { Applications: '/Applications' }, 'dmg'],
        ['extra', { 'Locket.app': 'dir', Applications: '/Applications', '.background': 'dir' }, 'dmg'],
        ['no-applications', { 'Locket.app': 'dir' }, 'dmg'],
        ['applications-elsewhere', { 'Locket.app': 'dir', Applications: '/tmp' }, 'dmg'],
        ['applications-dir', { 'Locket.app': 'dir', Applications: 'dir' }, 'dmg'],
        ['layout-link', { 'Locket.app': 'dir', Applications: '/Applications', '.DS_Store': '/tmp' }, 'dmg'],
        ['layout-empty', { 'Locket.app': 'dir', Applications: '/Applications', '.background.tiff': 'empty' }, 'dmg'],
        ['zip-link', { 'Locket.app': path.join(dir, 'elsewhere.app') }, 'zip'],
        ['zip-applications', { 'Locket.app': 'dir', Applications: '/Applications' }, 'zip'],
        ['zip-macosx', { 'Locket.app': 'dir', __MACOSX: 'dir' }, 'zip'],
      ] as const) {
        expect(archiveRootFailures(make(name, { ...(kind === 'dmg' ? layout : {}), ...entries }), kind), name).not.toEqual([])
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('packaging files', () => {
  it('Info.plist additions: macOS 13, a copyright, no ATS exceptions; LSEnvironment disables the compile cache', () => {
    const p = plist(path.resolve('packaging', 'Info.plist'))
    expect(p).toEqual({ ElectronSquirrelPreventDowngrades: true, LSEnvironment: LS_ENVIRONMENT, LSMinimumSystemVersion: '13.5', NSHumanReadableCopyright: expect.stringContaining('MIT') })
    // Electron's own LSEnvironment, which extendInfo replaces, is kept; the helper's window rule allows exactly this.
    expect(LS_ENVIRONMENT).toEqual({ MallocNanoZone: '0', NODE_DISABLE_COMPILE_CACHE: '1' })
    expect(plist(path.resolve('node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Info.plist'))['LSEnvironment']).toEqual({ MallocNanoZone: '0' })
    expect(fs.readFileSync(path.resolve('native', 'helper', 'Sources', 'EnvironmentRules.swift'), 'utf8'))
      .toContain('static let disableCompileCache = "NODE_DISABLE_COMPILE_CACHE=1"')
  })

  it('the cask installs the release DMG and bundled CLI, uses native updates and preserves the vault', () => {
    const cask = fs.readFileSync(path.resolve('packaging', 'homebrew', 'locket.rb'), 'utf8')
    expect(cask).toMatch(/^\s*app "Locket\.app"$/m)
    expect(cask).toMatch(/^\s*binary "#\{appdir\}\/Locket\.app\/Contents\/Resources\/bin\/locket"$/m)
    expect(cask).toContain('url "https://github.com/Standlc/locket/releases/download/v#{version}/Locket-#{version}-#{arch}.dmg"')
    expect(cask).toMatch(/^\s*auto_updates true$/m)
    expect(cask).toMatch(/^\s*depends_on macos: ">= :ventura"$/m)
    expect(cask).not.toMatch(/^\s*zap /m)
  })
})
