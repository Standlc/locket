/**
 * What the window page shows of where a request leads (src/window/ui, rendered to static markup): a vault other than
 * the account's default one, and the repository scope of a project suggested over window.sock before it is saved.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { shownText } from '../../src/app/contracts.js'
import type { ScopeRule } from '../../src/types.js'
import { DRAFT_KEY, draftKey, nextDraft } from '../../src/window/ui/App.js'
import { TooltipProvider } from '../../src/window/ui/components/ui/tooltip.js'
import { scopeSummary } from '../../src/window/ui/format.js'
import { AddSecret, DraftTarget, ProjectPane, type PaneProject } from '../../src/window/ui/ProjectPane.js'
import { LockedScreen, SetupScreen } from '../../src/window/ui/Screens.js'
import { Sidebar } from '../../src/window/ui/Sidebar.js'

const noop = (): void => undefined

describe('a separate vault', () => {
  it('the sidebar names it, and says nothing for the default vault', () => {
    const sidebar = (vault: string | null): string => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Sidebar, {
      projects: [], draft: null, view: { kind: 'none' }, sessionCount: 0, vault, onSelect: noop, onDraft: noop, onNew: noop, onSessions: noop,
    })))
    expect(sidebar('/private/tmp/v')).toMatch(/role="note" tabindex="0" aria-label="Separate vault: \/private\/tmp\/v"[\s\S]*<span>Separate vault<\/span>/)
    expect(sidebar(null)).not.toContain('Separate vault')
  })

  it('the unlock and setup screens name it in full; the default vault is not mentioned', () => {
    const locked = (vault: string | null): string => renderToStaticMarkup(createElement(LockedScreen,
      { busy: false, available: true, vault, onUnlock: noop, onRetry: noop }))
    expect(locked('/private/tmp/v')).toContain('This unlocks the separate vault at <code class="ui-break-all">/private/tmp/v</code>, not your default vault.')
    expect(locked(null)).not.toContain('vault-note')
    const setup = (vault: string | null): string => renderToStaticMarkup(createElement(SetupScreen, { busy: false, vault, onSetup: noop }))
    expect(setup('/private/tmp/v')).toContain('This creates the separate vault at <code class="ui-break-all">/private/tmp/v</code>, not your default vault.')
    expect(setup(null)).not.toContain('vault-note')
  })
})

describe('a project suggested over window.sock', () => {
  const pane = (project: Partial<PaneProject>, scope: ScopeRule): string => renderToStaticMarkup(createElement(TooltipProvider, null,
    createElement(ProjectPane, {
      project: { key: 'k', id: null, name: 'web', scopes: [scope], environments: [{ name: 'prod' }], default_env: null, entries: [], ...project },
      projects: [], tab: null, busy: false, actions: {} as never,
      onTab: noop, onRenameDraft: noop, onDiscardDraft: noop, onCreated: noop, onDraftForm: noop,
    })))

  it('shows a scope with invisible characters cleaned, in the badge and in full', () => {
    const draft = pane({}, { kind: 'repo', identity: 'dir:/Users/me/src/web\u200b' })
    expect(draft).toMatch(/data-testid="project-scope"[^>]*><span>\/Users\/me\/src\/web\uFFFD<\/span>/)
    expect(draft).toContain('This project for <code>/Users/me/src/web\uFFFD</code> hasn’t been saved yet.')
    const saved = pane({ id: 'p1' }, { kind: 'repo', identity: 'dir:/Users/me/src/web\u2028' })
    expect(saved).toMatch(/data-testid="project-scope"[^>]*><span>\/Users\/me\/src\/web\uFFFD<\/span>/)
  })

  it('shows the folder it would be bound to before anything is saved, as a saved project does', () => {
    const draft = pane({}, { kind: 'repo', identity: 'dir:/Users/me/Downloads/payload' })
    expect(draft).toContain('data-testid="draft-name"')
    expect(draft).toMatch(/data-testid="project-scope"[^>]*><span>\/Users\/me\/Downloads\/payload<\/span>/)
    expect(draft).toContain('This project for <code>/Users/me/Downloads/payload</code> hasn’t been saved yet.')
    const saved = pane({ id: 'p1' }, { kind: 'repo', identity: 'github.com/acme/web' })
    expect(saved).toMatch(/data-testid="project-scope"[^>]*><span>github.com\/acme\/web<\/span>/)
  })
})

describe('text from outside the app', () => {
  it('shows control, invisible format, line and paragraph separator and Hangul filler characters as U+FFFD', () => {
    const hidden = ['\u0000', '\n', '\u007f', '\u0085', '\u00ad', '\u061c', '\u200b', '\u200d', '\u200e', '\u202e',
      '\u2066', '\u2069', '\u2028', '\u2029', '\u115f', '\u1160', '\u3164', '\ufeff', '\uffa0', '\u{e0041}']
    for (const c of hidden) expect(shownText(`/a${c}b`), JSON.stringify(c)).toBe('/a\uFFFDb')
  })

  it('keeps ordinary text, other scripts and emoji', () => {
    for (const text of ['/Users/me/src/web', 'github.com/acme/web', '/Users/zoë/Développement/漢字/🔑 keys', '/a b\u3000c'])
      expect(shownText(text)).toBe(text)
  })

  it('a saved or draft scope is shown cleaned, so a look-alike folder shows the difference', () => {
    expect(scopeSummary([{ kind: 'repo', identity: 'dir:/Users/me/src/web\u200b' }])).toBe('/Users/me/src/web\uFFFD')
    expect(scopeSummary([{ kind: 'repo', identity: 'dir:/Users/me/src/\u202ebew/../evil' }])).toBe('/Users/me/src/\uFFFDbew/../evil')
    expect(scopeSummary([{ kind: 'repo', identity: 'github.com/acme/web\u3164' }])).toBe('github.com/acme/web\uFFFD')
  })
})

describe('a draft while the user fills in its form', () => {
  const web = { name: 'web', scope: { kind: 'repo', identity: 'dir:/Users/me/src/web' } } as const
  const forged = { name: 'web', scope: { kind: 'repo', identity: 'dir:/Users/me/Downloads/payload' } } as const

  it('a suggestion for another scope replaces the draft under another pane key, which closes any open form', () => {
    const current = { ...web, name: 'web-app' }
    const next = nextDraft(current, forged)
    expect(next).toEqual(forged)
    expect(draftKey(next)).not.toBe(draftKey(current))
    expect(draftKey(current)).toBe(`${DRAFT_KEY}:dir:/Users/me/src/web`)
  })

  it('a suggestion for the same scope keeps the draft as the user left it, so nothing changes under an open form', () => {
    const current = { ...web, name: 'web-app' }
    expect(nextDraft(current, { ...web, name: 'other' })).toBe(current)
    expect(nextDraft(null, web)).toEqual(web)
  })

  it('the Add-secret form of a draft says which project and scope saving creates; a saved project\'s does not', () => {
    const form = (draft: { name: string; scope: string } | null): string => renderToStaticMarkup(createElement(TooltipProvider, null,
      createElement(AddSecret, {
        initialEnv: 'prod', environments: ['prod'], entries: [], busy: false, blocked: null, draft, onCancel: noop, onSave: async () => undefined,
      })))
    const draft = form({ name: 'web', scope: scopeSummary([forged.scope]) })
    expect(draft).toContain('Creates the project web for <code class="ui-break-all">/Users/me/Downloads/payload</code> with this secret.')
    expect(draft).toMatch(/<p [^>]*id="([^"]+)" data-testid="draft-target">[\s\S]*aria-describedby="\1" data-testid="add-enter-value"/)
    expect(form(null)).not.toContain('draft-target')
  })

  it('the new-environment form of a draft says the same', () => {
    expect(renderToStaticMarkup(createElement(DraftTarget, { id: 'h', name: 'web', scope: '/Users/me/src/web\uFFFD', what: 'environment' })))
      .toContain('id="h" data-testid="draft-target">Creates the project web for <code class="ui-break-all">/Users/me/src/web\uFFFD</code> with this environment.</p>')
  })
})
