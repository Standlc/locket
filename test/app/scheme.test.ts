/** lsw://app/ (src/app/main/scheme.ts; 0.4 SchemeHandler.swift). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { APP_CSP } from '../../src/app/contracts.js'
import { appSchemeHandler, decide, loggedPath, refusalHeaders, servedFile, servedHeaders } from '../../src/app/main/scheme.js'

describe('decide', () => {
  it.each([
    ['lsw://app/', 'index.html', 'text/html; charset=utf-8'],
    ['lsw://app/index.html', 'index.html', 'text/html; charset=utf-8'],
    ['lsw://app/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['lsw://app/app.css', 'app.css', 'text/css; charset=utf-8'],
    ['lsw://app/sheet.html', 'sheet.html', 'text/html; charset=utf-8'],
    ['lsw://app/sheet.js', 'sheet.js', 'text/javascript; charset=utf-8'],
  ])('serves %s', (url, name, type) => {
    expect(decide('GET', url)).toEqual({ status: 200, name, type })
  })

  it.each([
    ['POST', 'lsw://app/index.html'],
    ['HEAD', 'lsw://app/index.html'],
    ['get', 'lsw://app/index.html'],
    ['GET', 'lsw://evil/index.html'],
    ['GET', 'lsw://app:8080/index.html'],
    ['GET', 'lsw://user@app/index.html'],
    ['GET', 'lsw://app.evil/index.html'],
    ['GET', 'lsw://app'],
    ['GET', 'https://app/index.html'],
  ])('403 for %s %s', (method, url) => {
    expect(decide(method, url)).toEqual({ status: 403 })
  })

  it.each([
    'lsw://app/x.js', 'lsw://app/%2E%2E/app.js', 'lsw://app/../app.js', 'lsw://app/./app.js', 'lsw://app/app.js/',
    'lsw://app//app.js', 'lsw://app/%61pp.js', 'lsw://app/app%2Ejs', 'lsw://app/sub/app.js', 'lsw://app/..%2Fpackage.json',
    'lsw://app/%5Capp.js', 'lsw://app/\\app.js', 'lsw://app/app.js?v=1', 'lsw://app/index.html#x', 'lsw://app/?x',
    'lsw://app/.env', 'lsw://app/constructor', 'lsw://app/__proto__', 'lsw://app/toString', 'lsw://app/APP.JS',
  ])('404 for %s', url => {
    expect(decide('GET', url)).toEqual({ status: 404 })
  })
})

describe('headers and paths', () => {
  it('200 and refusal headers', () => {
    expect(servedHeaders('text/css; charset=utf-8', 12)).toEqual({
      'Content-Type': 'text/css; charset=utf-8', 'Content-Length': '12', 'Content-Security-Policy': APP_CSP,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
    })
    expect(refusalHeaders()).toEqual({ 'Content-Length': '0', 'Cache-Control': 'no-store', 'Content-Security-Policy': APP_CSP })
  })

  it('servedFile stays directly under the web root', () => {
    expect(servedFile('/a/app.asar/web', 'app.js')).toBe('/a/app.asar/web/app.js')
    expect(servedFile('/a/web/', 'index.html')).toBe('/a/web/index.html')
    expect(servedFile('/a/web', '../app.js')).toBeNull()
    expect(servedFile('/a/web', 'x/app.js')).toBeNull()
    expect(servedFile('/a/web', '.')).toBeNull()
  })

  it('loggedPath keeps the path only', () => {
    expect(loggedPath('lsw://app/x.js?token=abc#frag')).toBe('/x.js')
    expect(loggedPath('https://example.com')).toBe('/')
    expect(loggedPath('lsw://app/' + 'a'.repeat(300))).toHaveLength(201)
  })
})

describe('appSchemeHandler', () => {
  let web: string
  const events: Record<string, unknown>[] = []
  const handler = (): ((r: Request) => Promise<Response>) => appSchemeHandler(web, { event: (type, fields = {}) => { events.push({ type, ...fields }) } })

  beforeAll(() => {
    web = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-web-'))
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(web, 'app.js'), 'console.log(1)')
    fs.writeFileSync(path.join(path.dirname(web), 'package.json'), '{}')
  })

  afterAll(() => {
    fs.rmSync(web, { recursive: true, force: true })
  })

  it('serves a file with its headers', async () => {
    const r = await handler()(new Request('lsw://app/app.js'))
    expect(r.status).toBe(200)
    expect(await r.text()).toBe('console.log(1)')
    expect(r.headers.get('content-security-policy')).toBe(APP_CSP)
    expect(r.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(r.headers.get('content-length')).toBe('14')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('404 for an allowed name that is missing, 403 for POST; logs status and path only', async () => {
    const missing = await handler()(new Request('lsw://app/app.css'))
    expect([missing.status, await missing.text()]).toEqual([404, ''])
    const post = await handler()(new Request('lsw://app/index.html', { method: 'POST', body: 'x' }))
    expect([post.status, post.headers.get('cache-control')]).toEqual([403, 'no-store'])
    expect(events).toEqual([{ type: 'scheme_refused', status: 404, path: '/app.css' }, { type: 'scheme_refused', status: 403, path: '/index.html' }])
  })
})
