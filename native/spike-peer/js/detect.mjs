// The daemon-side half (TypeScript in production): agent detection and session-root binding over the chain the
// helper returns. The helper only reports facts (kernel path, comm, argv0, interpreter script, matched marker specs).

/**
 * Default rules (settings-editable in production). Kernel facts first: `path` (proc_pidpath, resolves symlinks; with
 * hard links it may report either name) and `comm` (the exec'd file name). `argv0` is chosen by the parent and only
 * a hint. `script` is argv[1] of an interpreter (node, bun, python...). `markers` are set by an agent in the
 * environment of the commands it runs, so they mark DESCENDANTS of the agent, not the agent itself.
 * verified: what this spike saw on this machine (README §6).
 */
export const AGENT_RULES = [
  {
    agent: 'claude', verified: 'local: native binary, VS Code extension binary, env markers',
    comm: ['claude'],
    path: [/\/\.local\/share\/claude\/versions\/[^/]+$/, /\/ClaudeCode\.app\/Contents\/MacOS\/claude$/,
      /\/anthropic\.claude-code-[^/]+\/resources\/native-binary\/claude$/, /\/claude-code\/[^/]+\/claude$/],
    script: [/[/\\]@anthropic-ai[/\\]claude-code[/\\]/],
    markers: ['CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT'],
  },
  {
    agent: 'codex', verified: 'local: native binaries (standalone, app-server, ChatGPT.app); markers from binary strings only',
    comm: ['codex'],
    path: [/\/\.codex\/packages\/[^/]+\/releases\/[^/]+\/bin\/codex$/, /\/ChatGPT\.app\/Contents\/Resources\/codex$/, /\/codex$/],
    script: [/[/\\]@openai[/\\]codex[/\\]/],
    markers: ['CODEX_SANDBOX', 'CODEX_THREAD_ID'],
  },
  {
    agent: 'cursor-agent', verified: 'local: CURSOR_AGENT=1 in Cursor.app\'s agent exec code; cursor-agent CLI not installed',
    comm: ['cursor-agent'],
    path: [/\/cursor-agent$/, /\/\.local\/share\/cursor-agent\//],
    script: [/[/\\]cursor-agent[/\\]/],
    markers: ['CURSOR_AGENT=1'],
  },
  {
    agent: 'gemini', verified: 'unverified (not installed)',
    comm: ['gemini'], path: [/\/gemini$/], script: [/[/\\]@google[/\\]gemini-cli[/\\]/, /[/\\]bin[/\\]gemini$/],
    markers: ['GEMINI_CLI=1'],
  },
  {
    agent: 'aider', verified: 'unverified (not installed)',
    comm: ['aider'], path: [/\/aider$/], script: [/[/\\]aider$/, /[/\\]aider[/\\]__main__\.py$/],
    markers: [],
  },
  {
    agent: 'opencode', verified: 'unverified (not installed)',
    comm: ['opencode'], path: [/\/opencode$/], script: [/[/\\]opencode-ai[/\\]/, /[/\\]bin[/\\]opencode$/],
    markers: ['OPENCODE=1'],
  },
]

/** Generic agent markers, not tied to one agent. */
export const GENERIC_MARKERS = ['AI_AGENT']

const INTERPRETERS = /^(node|bun|deno|ruby|perl|Python|python[0-9.]*)$/

/** Which agent this process IS (by its executable), or null. */
export function agentOf(entry, rules = AGENT_RULES) {
  for (const r of rules) {
    if (r.comm.includes(entry.comm) || r.comm.includes(entry.name)) return r.agent
    if (typeof entry.path === 'string' && r.path.some(re => re.test(entry.path))) return r.agent
    if (typeof entry.script === 'string' && INTERPRETERS.test(entry.comm) && r.script.some(re => re.test(entry.script))) return r.agent
  }
  return null
}

/**
 * {agent, root, via, reason}:
 * - root: the nearest ancestor (never the peer itself) that is a known agent executable → bind tokens to it.
 * - agent detected by markers only (e.g. Cursor's IDE agent, a renamed binary): agent set, root null (spec decides).
 * - incomplete chain (peer gone, pid reused, broken link): agent 'unknown' → fail closed.
 */
export function classify(answer, rules = AGENT_RULES) {
  if (!answer || answer.type !== 'peer' || answer.complete !== true) {
    return { agent: 'unknown', root: null, via: 'incomplete', reason: answer?.reason ?? answer?.code ?? 'error' }
  }
  const chain = answer.chain
  for (let i = 1; i < chain.length; i++) {
    const a = agentOf(chain[i], rules)
    if (a) return { agent: a, root: rootOf(chain[i]), via: 'executable', index: i }
  }
  const all = new Set(rules.flatMap(r => r.markers).concat(GENERIC_MARKERS))
  for (let i = 0; i < chain.length; i++) {
    const m = (chain[i].markers ?? []).find(x => all.has(x))
    if (m) {
      const r = rules.find(x => x.markers.includes(m))
      return { agent: r?.agent ?? 'unknown', root: null, via: `marker ${m}`, index: i }
    }
  }
  return { agent: null, root: null, via: 'none' }
}

/** What a token records about its session root. */
export function rootOf(e) {
  return { pid: e.pid, pidversion: e.pidversion, uniqueid: e.uniqueid, start: e.start, name: e.name, path: e.path }
}

/**
 * Is the requester inside the session tree recorded at `secrets request` time? The root must appear in the
 * requester's verified chain with the same uniqueid (never reused within a boot) and the same start time; a pid that
 * was reused has neither. A complete chain is required: anything else fails closed.
 */
export function insideSession(answer, root) {
  if (!answer || answer.type !== 'peer' || answer.complete !== true) return false
  return answer.chain.slice(1).some(e => e.pid === root.pid && e.uniqueid === root.uniqueid && e.start === root.start)
}
