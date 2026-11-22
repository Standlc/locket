// What the page shows and remembers (SelfTest.swift selection.push-project, selection.create-draft,
// selection.repository-project-remains-viewable, remember_selection.window-json, new-project.*): a WindowShow on
// window.sock, a click in the sidebar, and New project through the test build's folder hook and the fake agent's
// describe_dir.
import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'
import { BILLING, call, GLOBAL, logged, rendered, setMode } from '../fixtures/ui.js'

function show(h: Harness, selection: Record<string, unknown>): Promise<Record<string, unknown>> {
  return h.socket({ v: 1, type: 'show', selection, agentCommand: ['/usr/bin/true'] })
}

/** A folder the test build's chooseFolder answers with. */
async function folder(h: Harness, name: string): Promise<string> {
  const dir = path.join(h.home, 'work', name)
  fs.mkdirSync(dir, { recursive: true })
  await h.app.evaluate((_e, d) => { (globalThis as unknown as { __lsTest: { folder: string | null } }).__lsTest.folder = d }, dir)
  return fs.realpathSync(dir)
}

test('a WindowShow selects a project, a repository project, or a draft for a new repository', async ({ harness }) => {
  const h = await harness()
  const page = h.page
  await rendered(page)
  expect(await show(h, { kind: 'project', projectId: BILLING })).toMatchObject({ type: 'ok' })
  await rendered(page, 'billing')
  await show(h, { kind: 'project', projectId: GLOBAL })
  await rendered(page, 'global')
  await expect(page.locator('[data-entry=OPENAI_API_KEY]')).toBeVisible()
  await expect(page.locator('[data-testid=project-pane] .scope-label')).toHaveCount(0)
  await show(h, { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } })
  await expect(page.locator('[data-testid=draft-entry] .project-name')).toHaveText('web')
  await expect(page.locator('[data-testid=draft-entry] .draft-status')).toHaveText('Draft')
  await expect(page.locator('[data-testid=project-pane]')).toHaveAttribute('data-draft', 'true')
  await expect(page.locator('[data-testid=project-pane] .scope-label, [data-testid=project-pane] .meta, .draft-notes')).toHaveCount(0)
  // A create for a repository a project already has selects that project.
  await show(h, { kind: 'create', name: 'other', scope: { kind: 'repo', identity: 'github.com/acme/billing' } })
  await rendered(page, 'billing')
  expect(logged(h, 'project_add')).toEqual([])
})

test('a project picked in the sidebar is remembered in window.json, 0600', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  await h.page.locator('.side [data-project=billing]').click()
  await rendered(h.page, 'billing')
  const state = path.join(h.home, 'window.json')
  const saved = (): unknown => { try { return (JSON.parse(fs.readFileSync(state, 'utf8')) as { lastProjectId?: unknown }).lastProjectId } catch { return null } }
  await expect.poll(saved).toBe(BILLING)
  expect(fs.statSync(state).mode & 0o777).toBe(0o600)
})

test('New project: a chosen folder, a failed create that keeps the form, then an empty project', async ({ harness }) => {
  const h = await harness()
  const page = h.page
  await rendered(page)
  const dir = await folder(h, 'repo-fresh')
  await page.evaluate(() => { (window as unknown as { __background: Element | null }).__background = document.querySelector('[data-testid=project-pane]') })
  await page.getByTestId('new-project').click()
  const dialog = page.locator('[role=dialog]').filter({ has: page.getByTestId('new-project-form') })
  await expect(dialog).toBeVisible()
  await page.getByTestId('choose-folder').click()
  await expect(page.getByTestId('chosen-dir')).toHaveText(/\/repo-fresh$/)
  expect(logged(h, 'describe_dir').at(-1)).toMatchObject({ dir })
  const form = await page.evaluate(() => {
    const background = (window as unknown as { __background: Element | null }).__background
    const f = document.querySelector('[data-testid=new-project-form]')
    return {
      name: document.querySelector<HTMLInputElement>('[data-testid=new-name]')?.value ?? null,
      submit: document.querySelector('[data-testid=new-continue]')?.textContent ?? null,
      scopeControls: f?.querySelectorAll('input[type=radio], [role=radio], [role=radiogroup]').length ?? -1,
      backgroundMounted: background !== null && background.isConnected && document.querySelector('[data-testid=project-pane]') === background
        && f?.closest('[role=dialog]')?.contains(background) === false,
    }
  })
  expect(form).toEqual({ name: 'repo-fresh', submit: 'Create project', scopeControls: 0, backgroundMounted: true })

  setMode(h, 'project-add-error')
  await page.getByTestId('new-continue').click()
  await expect(dialog).toContainText('Project creation failed (test).')
  await expect(page.getByTestId('new-continue')).toBeEnabled()
  await expect(page.getByTestId('new-name')).toHaveValue('repo-fresh')
  await expect(page.getByTestId('chosen-dir')).toHaveText(/\/repo-fresh$/)
  await expect(page.getByTestId('project-name')).toHaveText('api')
  await expect(page.getByTestId('draft-entry')).toHaveCount(0)
  expect(logged(h, 'project_add')).toHaveLength(1)

  setMode(h, 'normal')
  await page.getByTestId('new-continue').click()
  await expect(page.locator('[role=dialog]')).toHaveCount(0)
  await rendered(page, 'repo-fresh')
  await expect(page.getByTestId('project-pane')).not.toHaveAttribute('data-draft', 'true')
  await expect(page.getByTestId('empty-tab')).toBeVisible()
  await expect(page.getByTestId('create-empty-project')).toHaveCount(0)
  expect(logged(h, 'project_add')).toHaveLength(2)
  expect(logged(h, 'project_add').at(-1)).toMatchObject({ name: 'repo-fresh', scopes: [{ kind: 'repo', identity: 'github.com/acme/repo-fresh' }] })
  const list = await call(h, { call: 'request', body: { type: 'list' } })
  const created = (list['response'] as { projects: { name: string; entries: unknown[]; scopes: unknown[] }[] }).projects.find(p => p.name === 'repo-fresh')
  expect(created).toMatchObject({ entries: [], scopes: [{ kind: 'repo', identity: 'github.com/acme/repo-fresh' }] })
  expect(await h.app.evaluate(() => (globalThis as unknown as { __lsTest: { dialogs: unknown[] } }).__lsTest.dialogs)).toEqual([{ kind: 'folder', directory: null }])
})

test('New project before git init: the folder\'s future repository, and no scope text', async ({ harness }) => {
  const h = await harness()
  const page = h.page
  await rendered(page)
  const dir = await folder(h, 'not-yet-git')
  await page.getByTestId('new-project').click()
  await expect(page.getByTestId('new-project-form')).toBeVisible()
  await page.getByTestId('new-name').fill('not-yet-git')
  await expect(page.getByTestId('new-continue')).toBeDisabled()
  await page.getByTestId('choose-folder').click()
  await expect(page.getByTestId('chosen-dir')).toHaveText(/\/not-yet-git$/)
  await expect(page.getByTestId('new-continue')).toBeEnabled()
  await page.getByTestId('new-continue').click()
  await expect(page.locator('[role=dialog]')).toHaveCount(0)
  await rendered(page, 'not-yet-git')
  await expect(page.getByTestId('empty-tab')).toBeVisible()
  expect(logged(h, 'project_add')).toHaveLength(1)
  expect(logged(h, 'project_add')[0]).toMatchObject({ name: 'not-yet-git', scopes: [{ kind: 'repo', identity: `dir:${dir}/.git` }] })
  expect(fs.existsSync(path.join(dir, '.git'))).toBe(false)
  await expect(page.locator('[data-testid=project-pane] .scope-label, [data-testid=project-pane] .meta')).toHaveCount(0)
})
