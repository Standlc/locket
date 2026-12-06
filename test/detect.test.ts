/**
 * src/agent/detect.ts: every rule of ARCHITECTURE §8.3 (names, fragments, interpreter scripts, markers, session root
 * choice, the display chain), over chains shaped like the ones the peer spike observed (native/spike-peer/README.md).
 */
import { describe, it, expect } from 'vitest'
import {
  agentLabel, chainText, detectAgent, insideSession, isInterpreter, parseAgentRule, processNames, unverifiedText,
} from '../src/agent/detect.js'
import { validatePeerAnswer } from '../src/native/peer.js'
import { DEFAULT_SETTINGS } from '../src/types.js'
import type { PeerIdentity, ProcessInfo, Settings, UnverifiedReason } from '../src/types.js'
import {
  CLAUDE_MARKERS, CLAUDE_NATIVE, CLAUDE_NPM, HUMAN_API, HUMAN_TMUX, HUMAN_WORKTREE, LAUNCHD_CHILD, MARKER_ONLY, SPIKE_ANSWER,
  WINDOW, cli, refOf, unverified, verified,
} from './fixtures/fake-peer.js'

type Verified = Extract<PeerIdentity, { verified: true }>
const S: Settings = DEFAULT_SETTINGS

function proc(over: Partial<ProcessInfo>): ProcessInfo {
  return {
    pid: 900, ppid: 1, pidversion: 1, uniqueid: 900, puniqueid: 1, start: 1, uid: 501, name: 'x', comm: 'x', path: null,
    argv0: null, script: null, env: 'read', markers: [], link: 'parent', ...over,
  }
}

describe('parseAgentRule', () => {
  it('NAME and NAME:FRAGMENT', () => {
    expect(parseAgentRule('claude')).toEqual({ name: 'claude', fragment: null })
    expect(parseAgentRule('claude:/.local/share/claude/versions/')).toEqual({ name: 'claude', fragment: '/.local/share/claude/versions/' })
    expect(parseAgentRule('x:/a:b')).toEqual({ name: 'x', fragment: '/a:b' })
    expect(parseAgentRule('a'.repeat(64))).not.toBeNull()
    expect(parseAgentRule(`x:/${'f'.repeat(199)}`)).not.toBeNull()
  })

  it('rejects what settings forbid', () => {
    for (const bad of ['', ':/x', 'a/b', 'a'.repeat(65), 'x:', 'x:/', 'x:relative', `x:/${'f'.repeat(200)}`, 'tab\there', 'x:/a\nb', 'nul\u0000']) {
      expect(parseAgentRule(bad), JSON.stringify(bad)).toBeNull()
    }
  })
})

describe('names(p) and interpreters', () => {
  it('basename(path), comm, name, basename(argv0), lowercased, one script suffix removed', () => {
    const p = proc({ path: '/opt/bin/Codex', comm: 'codex-cli', name: 'Codex Main', argv0: '/usr/local/bin/x.mjs' })
    expect([...processNames(p)].sort()).toEqual(['codex', 'codex main', 'codex-cli', 'x'])
  })

  it('an interpreter adds its script; python3.12, Python and bun count', () => {
    expect(isInterpreter(proc({ path: '/opt/homebrew/bin/node' }))).toBe(true)
    expect(isInterpreter(proc({ comm: 'python3.12' }))).toBe(true)
    expect(isInterpreter(proc({ path: '/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python' }))).toBe(true)
    expect(isInterpreter(proc({ comm: 'bun' }))).toBe(true)
    expect(isInterpreter(proc({ comm: 'zsh', path: '/bin/zsh' }))).toBe(false)
    expect(processNames(proc({ comm: 'python3', script: '/Users/me/.local/bin/aider' })).has('aider')).toBe(true)
    expect(processNames(proc({ comm: 'node', script: '/x/gemini.js' })).has('gemini')).toBe(true)
    // A script of a non-interpreter is not a name.
    expect(processNames(proc({ comm: 'zsh', path: '/bin/zsh', script: '/x/claude' })).has('claude')).toBe(false)
  })
})

describe('packaged CLI launcher', () => {
  it('uses the shell behind the attested launcher as the session root and still sees agent ancestors', () => {
    const identity = verified([cli(410), { pid: 411, name: 'locket-helper' }, { pid: 412, name: 'zsh' }])
    const signed = { ...identity, trustedCLI: true }
    const detected = detectAgent(signed, S)
    expect(detected.root?.pid).toBe(412)
    expect(detected.chain.map(p => p.pid)).toEqual([410, 412])
    expect(insideSession(signed, refOf(identity.chain[2]!))).toBe(true)
    expect(insideSession(signed, refOf(identity.chain[1]!))).toBe(false)
    expect(detectAgent(identity, S).root?.pid).toBe(411)
    const agent = verified([cli(410), { pid: 411, name: 'locket-helper' }, { pid: 412, name: 'claude' }])
    expect(detectAgent({ ...agent, trustedCLI: true }, S).agent?.pid).toBe(412)
  })
})

describe('detectAgent: by executable', () => {
  it('Claude Code native: comm is its version, found by argv0 and by its path fragment; root = claude', () => {
    const d = detectAgent(CLAUDE_NATIVE, S)
    expect(d.agent).toEqual({ name: 'claude', pid: 4242, via: 'executable' })
    const claude = CLAUDE_NATIVE.chain[2]!
    expect(d.root).toEqual({ pid: 4242, uniqueid: claude.uniqueid, start: claude.start, name: 'claude', path: claude.path })
    expect(chainText(d.chain)).toBe('locket ← zsh ← claude (4242) ← zsh ← login ← iTerm2')
    expect(d.chain.filter(c => c.agent).map(c => c.pid)).toEqual([4242])
    expect(d.chain.filter(c => c.root).map(c => c.pid)).toEqual([4242])
    expect(agentLabel(d)).toBe('claude (4242)')

    // Only the fragment: argv0 rewritten by the parent, comm the version.
    const pathOnly = verified([cli(10), { pid: 11, name: '2.1.319', comm: '2.1.319', path: '/Users/me/.local/share/claude/versions/2.1.319', argv0: 'node' }])
    expect(detectAgent(pathOnly, S).agent).toEqual({ name: 'claude', pid: 11, via: 'executable' })
    // Only the argv0 (a hard-linked copy elsewhere).
    const argvOnly = verified([cli(10), { pid: 11, name: '2.1.319', comm: '2.1.319', path: '/opt/elsewhere/2.1.319', argv0: 'claude' }])
    expect(detectAgent(argvOnly, S).agent?.pid).toBe(11)
  })

  it('Claude Code from npm: node with the claude-code script, matched by the script fragment', () => {
    const d = detectAgent(CLAUDE_NPM, S)
    expect(d.agent).toEqual({ name: 'claude', pid: 4343, via: 'executable' })
    expect(d.root?.pid).toBe(4343)
    expect(chainText(d.chain)).toBe('locket ← zsh ← claude (4343) ← zsh ← login ← iTerm2')
  })

  it('the spike\'s observed chain: locket ← zsh ← claude (84195) ← zsh ← Code Helper ← Code', () => {
    const id = validatePeerAnswer(SPIKE_ANSWER, { markers: CLAUDE_MARKERS, uid: (SPIKE_ANSWER['peer'] as { euid: number }).euid })
    expect(id.verified).toBe(true)
    const d = detectAgent(id as Verified, S)
    expect(d.agent).toEqual({ name: 'claude', pid: 84195, via: 'executable' })
    expect(d.root).toMatchObject({ pid: 84195, uniqueid: 12610619, start: 1794141246357487, name: 'claude', path: '/Users/me/.local/share/claude/versions/2.1.319' })
    expect(chainText(d.chain)).toBe('locket ← zsh ← claude (84195) ← zsh ← Code Helper ← Code')
  })

  it('never the peer itself (our own CLI, even when it is an agent-named binary) and never launchd', () => {
    const peerNamedClaude = verified([{ pid: 10, comm: 'claude', name: 'claude', path: '/x/claude', argv0: 'claude' }, { pid: 11, comm: 'zsh', path: '/bin/zsh', env: 'hidden' }])
    const d = detectAgent(peerNamedClaude, S)
    expect(d.agent).toBeNull()
    expect(d.root?.pid).toBe(11)
    const id = verified([cli(10)])
    id.chain[1] = { ...id.chain[1]!, comm: 'claude', name: 'claude' }   // launchd renamed: still skipped
    expect(detectAgent(id, S).agent).toBeNull()
  })

  it('the nearest matching process wins; the rule NAME is what is shown', () => {
    const nested = verified([cli(10), { pid: 11, comm: 'codex', path: '/Users/me/.codex/packages/standalone/releases/0.50/bin/codex' }, { pid: 12, comm: '2.1.319', argv0: 'claude', path: '/p/2.1.319' }])
    expect(detectAgent(nested, S).agent).toEqual({ name: 'codex', pid: 11, via: 'executable' })
  })

  it('NAME rules are case-insensitive; FRAGMENT rules are case-sensitive substrings of path or an interpreter\'s script', () => {
    const upper = verified([cli(10), { pid: 11, comm: 'Aider', path: '/x/AIDER' }])
    expect(detectAgent(upper, S).agent?.name).toBe('aider')
    const rules: Settings = { ...S, agent_executables: ['tool:/Vendor/Tool/'] }
    expect(detectAgent(verified([cli(10), { pid: 11, path: '/opt/Vendor/Tool/bin/x' }]), rules).agent?.name).toBe('tool')
    expect(detectAgent(verified([cli(10), { pid: 11, path: '/opt/vendor/tool/bin/x' }]), rules).agent).toBeNull()
    // The script fragment counts only for an interpreter.
    expect(detectAgent(verified([cli(10), { pid: 11, comm: 'deno', path: '/bin/deno', script: '/opt/Vendor/Tool/main.ts' }]), rules).agent?.pid).toBe(11)
    expect(detectAgent(verified([cli(10), { pid: 11, comm: 'zsh', path: '/bin/zsh', script: '/opt/Vendor/Tool/main.ts' }]), rules).agent).toBeNull()
  })

  it('the lists come from the settings: removing claude stops the detection; an added name works; invalid rules never match', () => {
    const noClaude: Settings = { ...S, agent_executables: S.agent_executables.filter(r => !r.startsWith('claude')) }
    const d = detectAgent(CLAUDE_NATIVE, noClaude)
    expect(d.agent).toEqual({ name: 'an AI agent', pid: null, via: 'marker', marker: 'CLAUDECODE=1' })
    const mine: Settings = { ...S, agent_executables: ['myagent', 'bad/rule', 'x:relative'] }
    expect(detectAgent(verified([cli(10), { pid: 11, comm: 'myagent', path: '/opt/myagent' }]), mine).agent?.name).toBe('myagent')
    expect(detectAgent(verified([cli(10), { pid: 11, comm: 'bad', path: '/opt/bad/rule' }]), mine).agent).toBeNull()
  })
})

describe('detectAgent: by marker', () => {
  it('a marker-only agent under a per-command shell: agent via marker, root null', () => {
    const d = detectAgent(MARKER_ONLY, S)
    expect(d.agent).toEqual({ name: 'an AI agent', pid: null, via: 'marker', marker: 'CURSOR_AGENT=1' })
    expect(d.root).toBeNull()
    expect(agentLabel(d)).toBe('an AI agent (CURSOR_AGENT=1)')
    expect(d.chain.some(c => c.agent || c.root)).toBe(false)
    expect(chainText(d.chain)).toBe('locket ← zsh ← Cursor Helper (Plugin) ← Cursor')
  })

  it('the first spec of the nearest marked process; markers are only read from readable environments and the settings list', () => {
    const two = verified([cli(10, ['AI_AGENT', 'CLAUDECODE=1']), { pid: 11, comm: 'x', markers: ['CODEX_SANDBOX'] }])
    expect(detectAgent(two, S).agent?.marker).toBe('AI_AGENT')
    const far = verified([cli(10), { pid: 11, comm: 'x', markers: ['CODEX_SANDBOX'] }])
    expect(detectAgent(far, S).agent).toMatchObject({ via: 'marker', marker: 'CODEX_SANDBOX' })
    // A marker on a process whose environment is hidden (an Apple binary) is ignored, even if a helper reported one.
    const hidden = verified([cli(10)])
    hidden.chain[0] = { ...hidden.chain[0]!, env: 'hidden', markers: ['CLAUDECODE=1'] }
    expect(detectAgent(hidden, S).agent).toBeNull()
    // A marker no longer in the settings list does not count.
    expect(detectAgent(MARKER_ONLY, { ...S, agent_env_markers: ['AI_AGENT'] }).agent).toBeNull()
  })

  it('an executable anywhere in chain[1..] wins over markers on the CLI', () => {
    expect(detectAgent(CLAUDE_NATIVE, S).agent?.via).toBe('executable')
  })
})

describe('detectAgent: no agent', () => {
  it('a person in a terminal: root = the shell that ran secrets', () => {
    const d = detectAgent(HUMAN_API, S)
    expect(d.agent).toBeNull()
    expect(d.root).toMatchObject({ pid: 5100, name: 'zsh', path: '/bin/zsh' })
    expect(chainText(d.chain)).toBe('locket ← zsh (5100) ← login ← iTerm2')
    expect(agentLabel(d)).toBeNull()
    expect(detectAgent(HUMAN_WORKTREE, S).root?.pid).toBe(5200)
  })

  it('a tmux pane (an adopted edge): complete, root = the pane\'s shell', () => {
    expect(HUMAN_TMUX.chain[3]!.link).toBe('adopted')
    const d = detectAgent(HUMAN_TMUX, S)
    expect(d.agent).toBeNull()
    expect(d.root?.pid).toBe(5300)
    expect(chainText(d.chain)).toBe('locket ← zsh (5300) ← tmux')
  })

  it('a launchd parent → root null; the window host shows as Locket', () => {
    expect(detectAgent(LAUNCHD_CHILD, S)).toEqual({ agent: null, root: null, chain: [{ name: 'locket', pid: 7101, agent: false, root: false }] })
    const w = detectAgent(WINDOW, S)
    expect(w.root).toBeNull()
    expect(chainText(w.chain)).toBe('Locket')
  })

  it('the display chain stops before launchd and keeps at most 8 items, nearest first', () => {
    const specs = [cli(100), ...Array.from({ length: 12 }, (_, i) => ({ pid: 101 + i, comm: `p${i}`, path: `/bin/p${i}` }))]
    const d = detectAgent(verified(specs), S)
    expect(d.chain).toHaveLength(8)
    expect(d.chain.map(c => c.pid)).toEqual([100, 101, 102, 103, 104, 105, 106, 107])
    expect(d.chain.some(c => c.pid === 1)).toBe(false)
  })

  it('a process without a path shows its comm', () => {
    const d = detectAgent(verified([cli(10), { pid: 11, comm: 'mystery', path: null }]), S)
    expect(chainText(d.chain)).toBe('locket ← mystery (11)')
  })
})

describe('insideSession', () => {
  it('true only for a verified chain holding the root (pid, uniqueid and start) in chain[1..]', () => {
    const root = refOf(CLAUDE_NATIVE.chain[2]!)
    expect(insideSession(CLAUDE_NATIVE, root)).toBe(true)
    const later = verified([cli(6500, CLAUDE_MARKERS), { pid: 6501, comm: 'zsh', path: '/bin/zsh', env: 'hidden' }, { ...CLAUDE_NATIVE.chain[2]!, adopted: false }])
    expect(insideSession(later, root)).toBe(true)
    expect(insideSession(HUMAN_API, root), 'another session').toBe(false)
    expect(insideSession(CLAUDE_NATIVE, { ...root, uniqueid: root.uniqueid + 1 }), 'a reused pid: new uniqueid').toBe(false)
    expect(insideSession(CLAUDE_NATIVE, { ...root, start: root.start + 1 }), 'a reused pid: new start').toBe(false)
    const asPeer = refOf(CLAUDE_NATIVE.chain[0]!)
    expect(insideSession(CLAUDE_NATIVE, asPeer), 'the peer itself is not inside its own session').toBe(false)
    for (const r of ['no_helper', 'helper_failed', 'pid_reused', 'link_broken', 'too_deep'] as UnverifiedReason[]) {
      expect(insideSession(unverified(r), root)).toBe(false)
    }
    expect(insideSession(null, root)).toBe(false)
  })
})

describe('unverifiedText', () => {
  it('the §8.1 lines', () => {
    expect(unverifiedText('no_helper')).toBe('the native helper is not available, so the calling process cannot be verified')
    expect(unverifiedText('helper_failed')).toBe('the native helper could not read the calling process')
    expect(unverifiedText('pid_reused')).toBe('the calling process changed while it was being read')
    expect(unverifiedText('link_broken')).toBe('the calling process changed while it was being read')
    expect(unverifiedText('too_deep')).toBe('the calling process is nested too deeply to verify')
  })
})
