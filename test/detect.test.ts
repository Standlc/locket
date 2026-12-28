/**
 * src/agent/detect.ts: every rule of ARCHITECTURE §8.3 (names, fragments, interpreter scripts, markers, session root
 * choice, the display chain), over chains shaped like the ones the peer spike observed (native/spike-peer/README.md).
 */
import { describe, it, expect } from 'vitest'
import {
  agentLabel, chainText, detectAgent, grantRootOf, insideSession, isInterpreter, parseAgentRule, processNames, unverifiedText,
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

describe('grantRootOf (where a user grant is bound, §9.3)', () => {
  const TMUX = { pid: 5299, name: 'tmux', comm: 'tmux', path: '/opt/homebrew/Cellar/tmux/3.5a/bin/tmux', argv0: 'tmux', env: 'read' as const }
  const LAUNCHER = { pid: 5460, name: 'locket-helper', comm: 'locket-helper', path: '/Applications/Locket.app/Contents/MacOS/locket-helper' }
  const SH = { pid: 5520, name: 'sh', comm: 'sh', path: '/bin/sh', argv0: 'sh', env: 'hidden' as const }
  const rootOf = (id: Verified) => grantRootOf(id, detectAgent(id, S))

  it('a shell in a terminal tab or a tmux pane: the shell, whose parent is login, the terminal app or the tmux server', () => {
    expect(rootOf(HUMAN_API)).toMatchObject({ pid: 5100, name: 'zsh' })
    expect(rootOf(HUMAN_WORKTREE)?.pid).toBe(5200)
    expect(rootOf(HUMAN_TMUX)).toMatchObject({ pid: 5300, name: 'zsh' })
    // Only the root's own parent counts: a terminal app that launchd started is fine as that parent.
    const alacritty = verified([cli(5401), { pid: 5400, name: 'zsh', comm: 'zsh', path: '/bin/zsh', argv0: '-zsh', env: 'hidden' },
      { pid: 5399, name: 'alacritty', comm: 'alacritty', path: '/Applications/Alacritty.app/Contents/MacOS/alacritty' }])
    expect(rootOf(alacritty)?.pid).toBe(5400)
    // The packaged CLI from that shell: the root is behind the launcher, and so is the parent that is checked.
    expect(rootOf({ ...verified([cli(5461), LAUNCHER, { pid: 5100, name: 'zsh', comm: 'zsh', path: '/bin/zsh' },
      { pid: 5099, name: 'login', comm: 'login', path: '/usr/bin/login' }]), trustedCLI: true })?.pid).toBe(5100)
    // A script the shell runs: the script is the root, and its parent is the shell.
    expect(rootOf(verified([cli(5451), { pid: 5450, name: 'bash', comm: 'bash', path: '/bin/bash' }, { pid: 5100, name: 'zsh', comm: 'zsh', path: '/bin/zsh' }]))?.pid).toBe(5450)
    // `npm run dev:cli` (README "From a checkout"): scripts/dev-cli.mjs spawns the CLI, so that per-invocation wrapper
    // is the root, and the grant ends with the command.
    const node = '/opt/homebrew/bin/node'
    const devCli = verified([cli(5481), { pid: 5480, name: 'node', comm: 'node', path: node, script: '/Users/me/src/locket/scripts/dev-cli.mjs' },
      { pid: 5479, name: 'node', comm: 'node', path: node, script: '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js' },
      { pid: 5100, name: 'zsh', comm: 'zsh', path: '/bin/zsh' }])
    expect(rootOf(devCli)?.pid).toBe(5480)
  })

  it("a root whose parent is launchd gets none: a tmux server running `tmux new-window 'locket add X'`, an adopted sh, an app running locket itself", () => {
    // `zsh -c 'locket add X'` execs locket, so the tmux server itself ran it; launchd adopted the server.
    const tmuxServer = verified([cli(5701), { ...TMUX, adopted: true }])
    expect(tmuxServer.chain.map(p => [p.pid, p.link])).toEqual([[5701, 'peer'], [5299, 'parent'], [1, 'adopted']])
    expect(detectAgent(tmuxServer, S)).toMatchObject({ agent: null, root: { pid: 5299, name: 'tmux' } })
    expect(rootOf(tmuxServer)).toBeNull()
    expect(rootOf({ ...verified([cli(5711), LAUNCHER, { ...TMUX, adopted: true }]), trustedCLI: true }), 'packaged CLI').toBeNull()
    // `nohup sh -c 'locket add X' &` from a shell that then exited: launchd adopted the sh.
    const adoptedSh = verified([cli(5521), { ...SH, adopted: true }])
    expect(adoptedSh.chain.at(-1)).toMatchObject({ pid: 1, link: 'adopted' })
    expect(detectAgent(adoptedSh, S).root?.pid).toBe(5520)
    expect(rootOf(adoptedSh)).toBeNull()
    // Started by launchd directly (`launchctl submit -- sh -c 'locket …'`): a plain `parent` link to launchd.
    expect(rootOf(verified([cli(5531), { ...SH, pid: 5530 }]))).toBeNull()
    // An app's main process that runs locket itself (a launcher app): the app is the root and launchd its parent.
    const app = verified([cli(5541), { pid: 5540, name: 'Launcher', comm: 'Launcher', path: '/Applications/Launcher.app/Contents/MacOS/Launcher' }])
    expect(detectAgent(app, S)).toMatchObject({ agent: null, root: { pid: 5540 } })
    expect(rootOf(app)).toBeNull()
  })

  // The chains observed with `ps` for VS Code: terminals and tasks run from a Code Helper whose parent is Code.
  const CODE = { pid: 49117, name: 'Code', comm: 'Code', path: '/Applications/Visual Studio Code.app/Contents/MacOS/Code' }
  const CODE_HELPER = {
    pid: 56688, name: 'Code Helper', comm: 'Code Helper',
    path: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper',
  }
  const shellAt = (pid: number, path = '/bin/zsh') => {
    const n = path.slice(path.lastIndexOf('/') + 1)
    return { pid, name: n, comm: n, path, argv0: `-${n}`, env: 'hidden' as const }
  }

  it('an app bundle process as the root gets none: a VS Code or Cursor task runs from the helper that hosts every terminal', () => {
    // A VS Code task: `zsh -c 'locket add X'` execs locket (a `process` task runs it directly), so Code Helper ran it.
    const task = verified([cli(5801), CODE_HELPER, CODE])
    expect(detectAgent(task, S)).toMatchObject({ agent: null, root: { pid: 56688, name: 'Code Helper' } })
    expect(rootOf(task)).toBeNull()
    expect(rootOf({ ...verified([cli(5811), LAUNCHER, CODE_HELPER, CODE]), trustedCLI: true }), 'packaged CLI').toBeNull()
    // The extension host, and Cursor's helper.
    const plugin = { pid: 56746, name: 'Code Helper (Plugin)', comm: 'Code Helper (Plu', path: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)' }
    expect(rootOf(verified([cli(5821), plugin, CODE]))).toBeNull()
    const cursor = { pid: 30000, name: 'Cursor', comm: 'Cursor', path: '/Applications/Cursor.app/Contents/MacOS/Cursor' }
    expect(rootOf(verified([cli(5831), { pid: 30010, name: 'Cursor Helper', comm: 'Cursor Helper', path: '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper' }, cursor]))).toBeNull()
    // A session server inside a terminal app's bundle (modelled on iTerm2's iTermServer) that runs locket itself; any
    // letter case of `.app/Contents/`.
    const ITERM = { pid: 5000, name: 'iTerm2', comm: 'iTerm2', path: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }
    expect(rootOf(verified([cli(5841), { pid: 5010, name: 'iTermServer', comm: 'iTermServer', path: '/Applications/iTerm.app/Contents/MacOS/iTermServer' }, ITERM]))).toBeNull()
    expect(rootOf(verified([cli(5851), { pid: 5020, name: 'host', comm: 'host', path: '/Applications/Some.APP/contents/MacOS/host' }, ITERM]))).toBeNull()
    // A root whose path cannot be read could be such a host: none.
    expect(rootOf(verified([cli(5861), { ...shellAt(5860), path: null }, CODE_HELPER, CODE]))).toBeNull()
    // Other tools inside an app bundle count too, such as Xcode's make when Xcode is the selected developer directory.
    expect(rootOf(verified([cli(5871), { pid: 5870, name: 'make', comm: 'make', path: '/Applications/Xcode.app/Contents/Developer/usr/bin/make' }, shellAt(5100)]))).toBeNull()
    // Only Python is left out: a node inside an app bundle counts.
    expect(rootOf(verified([cli(5881), { pid: 5880, name: 'node', comm: 'node', path: '/Applications/Some.app/Contents/Resources/node' }, shellAt(5100)]))).toBeNull()
  })

  it('shells keep durations, whatever app hosts them: a VS Code terminal, Terminal or iTerm2, Homebrew shells; so does Python from Python.app', () => {
    // A VS Code terminal's zsh ran locket; its parent, Code Helper, is in a bundle, but the root is zsh.
    expect(rootOf(verified([cli(5901), shellAt(5900), CODE_HELPER, CODE]))).toMatchObject({ pid: 5900, name: 'zsh' })
    expect(rootOf({ ...verified([cli(5911), LAUNCHER, shellAt(5910), CODE_HELPER, CODE]), trustedCLI: true })?.pid).toBe(5910)
    // iTerm2: zsh ← login ← iTerm2 (HUMAN_API), or ← an iTermServer outside the bundle that launchd adopted.
    expect(rootOf(HUMAN_API)?.pid).toBe(5100)
    const LOGIN = { pid: 5929, name: 'login', comm: 'login', path: '/usr/bin/login', env: 'unreadable' as const, uid: 0 }
    const server = { pid: 5928, name: 'iTermServer-3.5.4', comm: 'iTermServer-3.5.', path: '/Users/me/Library/Application Support/iTerm2/iTermServer-3.5.4', adopted: true }
    expect(rootOf(verified([cli(5931), shellAt(5930), LOGIN, server]))?.pid).toBe(5930)
    // Terminal, /bin/bash, and Homebrew shells (real paths under the Cellar).
    const terminal = { pid: 5940, name: 'Terminal', comm: 'Terminal', path: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' }
    expect(rootOf(verified([cli(5951), { pid: 5950, name: 'bash', comm: 'bash', path: '/bin/bash' }, { ...LOGIN, pid: 5949 }, terminal]))?.pid).toBe(5950)
    for (const path of ['/opt/homebrew/Cellar/zsh/5.9/bin/zsh', '/opt/homebrew/Cellar/bash/5.2.37/bin/bash', '/opt/homebrew/Cellar/fish/3.7.1/bin/fish']) {
      expect(rootOf(verified([cli(5961), shellAt(5960, path), { ...LOGIN, pid: 5959 }, terminal]))?.pid, path).toBe(5960)
    }
    // A Python script: the python3 of Apple's command line tools (and every framework build) runs from Python.app.
    const python = {
      pid: 5970, name: 'Python', comm: 'Python', script: '/Users/me/deploy.py',
      path: '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python',
    }
    expect(rootOf(verified([cli(5971), python, shellAt(5100)]))?.pid).toBe(5970)
  })

  it('none for an agent, a chain without a root, or a detection of another chain', () => {
    expect(rootOf(CLAUDE_NATIVE)).toBeNull()
    expect(rootOf(CLAUDE_NPM)).toBeNull()
    expect(rootOf(MARKER_ONLY)).toBeNull()
    expect(rootOf(LAUNCHD_CHILD)).toBeNull()
    expect(rootOf(WINDOW)).toBeNull()
    expect(grantRootOf(HUMAN_WORKTREE, detectAgent(HUMAN_API, S))).toBeNull()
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
