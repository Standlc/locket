# Peer-identity spike (v2 decisions §3)

How the Node daemon gets a kernel-verified identity of the process on the other end of its Unix socket, and of that
process's ancestry, so that agent tokens can be bound to a session's process tree and user grants can refuse agent
processes. Everything here is measured on this machine: macOS 26.6.2 (25G83), arm64, SIP on, Developer Mode off,
Node 24.20.0 (Homebrew), Swift 6.3.3, Apple clang 21.

```
./run.sh            rebuild everything, rerun every check (about 90 s: 30 s compiling a copy of the helper,
                    35-40 s for the pid-reuse experiment, which forks about 100,000 short-lived processes)
./run.sh --quick    skip the pid-reuse experiment
N=500 ./run.sh      more latency samples (default 200 per method)
```

It prints `PASS` / `FAIL` / `SKIP` per check. Last full run: **59 passed, 0 failed, 8 skipped**. The skips are
agents that are not installed here (Gemini CLI, aider, opencode, the cursor-agent CLI). No check touches
`~/Library/Application Support/locket` (run.sh sets `LOCKET_HOME` to a fresh `/tmp/lsXXXX` and
`LOCKET_HELPER=none`). No check shows UI or writes the pasteboard. Every process a check starts is killed, and
the last check verifies that. Steps that need a person, such as running inside other agents, are in
[MANUAL.md](MANUAL.md).

## Recommendation

1. **Add a `peer` subcommand to `locket-helper`, and pass it the accepted socket as fd 3 through
   `spawn`'s stdio array (approach a).** The subcommand reads `getsockopt(LOCAL_PEERTOKEN)`, walks up to launchd and
   prints one JSON line (shape below). Measured with a copy of the real helper plus this subcommand: **3.36 ms p50,
   3.83 ms p95** per call, plus 0.14 ms for the existing SHA-256 pin check. This approach uses only documented Node
   API, adds no new shipped artifact, keeps hash pinning as it is, and keeps code that parses other processes' memory
   out of the process that holds K.
2. **Capture early.** `LOCAL_PEERTOKEN` does **not** return an identity saved at connect time. It looks up, at query
   time, the last process that used the peer socket. When that pid has been reused, it names a process that never
   touched the socket (proven below). So the daemon starts the `peer` call as soon as it has parsed the request
   line, before the request waits on the mutex. The decision then uses that capture. Any later re-query must match
   `(pid, pidversion)`.
3. **Call it only when the answer can change the outcome.** That means `run`, `request`, and writes that a user
   write grant would otherwise cover. `list`, `status`, `lock` and `grants` never pay for it.
4. **After the call, run `socket.resume()`.** Node pauses a socket that it passes in a stdio array (proven). Without
   the resume, the daemon never sees the client's `end` or `close`, and `server.close()` never completes.
5. **Identity tuples.** For the peer: the audit token's `(pid, pidversion)`. The helper requires that `chain[0]` has
   that same pidversion. Each link of the chain is checked with uniqueid: the parent's `p_uniqueid` must equal the
   child's `p_puniqueid`. For the session root: `(pid, uniqueid, start)`. Do not use pidversion for the root, because
   `exec` changes it.
6. **Exit detection.** Add kqueue `EVFILT_PROC`/`NOTE_EXIT` to the long-running `watch`, which already runs while K
   is held, the only time tokens exist. Arm the event first, then verify uniqueid. The authority stays the lazy
   check: a token is valid only when its root appears in the chain the helper just verified for the requester.
7. **Fail closed.** If the helper is missing, fails, times out, or returns an incomplete chain: refuse tokens,
   refuse `request`, and do not let user grants cover the request (treat it as possibly an agent).
8. **Rejected for now:** (c), the N-API addon, at 0.09 ms, with token capture alone in 3 µs. It is the upgrade path
   if every request ever needs identity. Its costs are listed below. Also rejected: (b), sending the socket to a
   long-running helper over Node's IPC channel. It works, at 0.13 ms, but it depends on Node's undocumented IPC wire
   protocol, including the replies Node waits for (proven).

## 1. Peer identity

### Latency (200 connections per method after 10 warm-up connections; load average about 4)

One external Node client, standing in for the CLI, makes sequential connections. The server measures the time from
"request line received" to "identity JSON parsed", and checks that the identity is the client.

| method | p50 ms | p95 ms | p99 ms | work inside, p50 |
|---|---:|---:|---:|---:|
| (a) spawn `peer-exe` (C), socket as fd 3 | 1.13 | 1.33 | 1.52 | 0.093 |
| (a) spawn `peer-helper peer` (Swift + Foundation), fd 3 | 2.66 | 3.07 | 3.30 | 0.259 |
| (a) floor: spawn the real `locket-helper version` (AppKit-linked, no work) | 3.08 | 3.44 | 4.24 | – |
| **(a) spawn a copy of the real helper with `peer` added (= production)** | **3.36** | **3.83** | **4.17** | – |
| (b) long-running `peer-serve`, socket sent over Node's IPC channel | 0.126 | 0.149 | 0.181 | 0.093 |
| (c) N-API addon, token + chain in-process | 0.086 | 0.106 | 0.113 | 0.078 |
| (c) N-API addon, token only (the accept-time capture) | 0.003 | 0.005 | 0.009 | – |

Under a load average of 7, with other agents busy on the machine, the p95 of the spawn methods rose to 4-8 ms and
p99 to 13 ms. The in-process methods did not move. "Work inside" is the time spent in the binary itself. The rest
is spawn cost: dyld, and in production, loading AppKit, which explains why the real helper costs 3 ms before doing
any work. "Chain" here means 11 processes, each with an environment scan.

### What the kernel actually returns (js/semantics.mjs)

| situation | `LOCAL_PEERTOKEN` | `LOCAL_PEERPID` | `LOCAL_PEERCRED` |
|---|---|---|---|
| client alive, waiting for its answer | client (pid, pidversion, euid…) | client | client uid |
| client exited, socket closed | `ENOTCONN` | -1 | uid |
| client exited, its child still holds the fd, silent | **`EINVAL`** (not connect-time) | the dead pid | uid (connect-time) |
| the fd was handed to a child, and the child wrote | **the child** | the child | uid |
| as row 3, then the dead client's pid is reused (99,035 forks, 33.6 s) | **the new process**: pid same, pidversion, uniqueid and start all new | that pid | uid |

So the token describes the process that last used the peer socket (`so->last_pid`), looked up live. It is not
remembered from `connect()`. The fix is the capture-early rule above. The window between the client's write and the
capture is a few milliseconds, while a pid cycle takes more than 30 s. The check "accept-time capture + re-check
catches it" shows that pidversion, uniqueid and start time all differ after reuse.

### Approaches

- **(a) spawn per request with the socket in the stdio array.** The stdio array is documented Node behavior: "the
  stream's underlying file descriptor is duplicated in the child process". It is simple and isolated. The cost is
  one process spawn. Pitfall: Node calls `readStop()` and pauses that socket, so you must call `socket.resume()`
  afterwards (check `bench` plus a separate experiment).
- **(b) long-running helper receiving fds.** Node's only way to pass an fd is the `child_process` IPC channel
  (`subprocess.send(msg, socket, {keepOpen: true})`). That is newline JSON on the socketpair named by
  `NODE_CHANNEL_FD`, with `SCM_RIGHTS` attached to the `{"cmd":"NODE_HANDLE",…}` write. `c/peer-serve.c` speaks this
  protocol. It must reply `NODE_HANDLE_ACK`, or Node queues every later handle. Because the socket came from a
  `net.Server`, Node also polls the receiver with `NODE_SOCKET_NOTIFY_CLOSE`. **Without the
  `NODE_SOCKET_ALL_CLOSED` reply, `server.close()` never calls back (verified).** The Node docs call IPC with
  non-Node children unsupported. It is fast, but fragile across Node releases.
- **(c) N-API addon** (`c/addon.c`, Node-API v8, one binary per arch, ABI-stable across Node versions). It builds
  with a one-line clang command against the headers Node ships (`<prefix>/include/node`), with no node-gyp. It
  reads `socket._handle.fd`, which is undocumented but long-stable. Distribution cost:
  - two more prebuilt binaries, or one universal binary. Verified here: 87 KB arm64, 119 KB universal; x86_64 runs
    under Rosetta. They ship in `@locket/darwin-<arch>` next to the helper.
  - build.sh would record their SHA-256 in `helper-hashes.ts`, and the loader would check the hash and then call
    `process.dlopen`. A same-user attacker can swap the file between those two steps; copying it into a 0700
    directory first mitigates that.
  - Node builds with hardened runtime need `disable-library-validation` to load an ad-hoc-signed addon. Homebrew
    Node is not hardened. Unverified for the nodejs.org pkg.
  - the main cost: memory-unsafe C that parses other processes' memory (`KERN_PROCARGS2`) would run inside the
    process that holds K.
- **(d) other routes, all rejected.**
  - Node 24 has no FFI (`node:ffi` gives `ERR_UNKNOWN_BUILTIN_MODULE`).
  - `getpeereid` gives only a uid, and Node does not expose it.
  - Enumerating every process's fds with `proc_pidfdinfo`, as `lsof` does, is racy, slow, and attests nothing.
  - A client-reported pid cannot be verified without one of the routes above.
  - Making the helper the socket's front door (accepting connections itself) would hand the fds back to Node over
    the same undocumented IPC protocol.

## 2. Ancestry (js/chain.mjs)

Each process costs one `proc_pidinfo(PROC_PIDT_BSDINFOWITHUNIQID)` call (flavor 18: ppid, uid, start time, comm,
name, uniqueid, puniqueid, p_idversion), one `proc_pidpath`, and two `sysctl(KERN_PROCARGS2)` calls (a size query,
then the read). Another uid's process (`login`, `launchd`) returns `EPERM` for flavor 18 and for
`PROC_PIDTBSDINFO`. For those, the walk uses flavor 17 (uniqid) together with `PROC_PIDT_SHORTBSDINFO` and
`kinfo_proc` (start time), and reads flavor 17 a second time to catch a pid changing hands between the reads. The
whole 11-process chain takes 0.1-0.26 ms.

**Observed chain** for a CLI started the way this agent's Bash tool starts commands (`js/whoami.mjs` run from that
tool):

```
node 62434 (the CLI; env readable: CLAUDECODE=1, CLAUDE_CODE_ENTRYPOINT, AI_AGENT match)
 <- zsh 62433            /bin/zsh, a fresh shell for every Bash call (start time = the call); env HIDDEN
 <- 2.1.319 84195        Claude Code: comm "2.1.319", path ~/.local/share/claude/versions/2.1.319, argv0 "claude";
                         its own env has no CLAUDECODE (it sets it for its children only)
 <- zsh 93217            the terminal shell claude was started from; env HIDDEN
 <- Code Helper 20074    VS Code's terminal host
 <- Code 20009
 <- launchd 1            env unreadable (other uid, EINVAL)
```

Every link was verified by uniqueid, and the classification was `agent=claude via=executable
root=2.1.319(84195)`. Run inside run.sh, the same chain has two more levels (bash for run.sh, node for the
harness). Agent variable **names** in the CLI's environment (values are never read by the tools):
`CLAUDECODE, CLAUDE_CODE_ENTRYPOINT, AI_AGENT, CLAUDE_PID, CLAUDE_CODE_EXECPATH, CLAUDE_CODE_SESSION_ID,
CLAUDE_CODE_CHILD_SESSION, CLAUDE_CODE_SESSION_ATTENDED, CLAUDE_EFFORT, CLAUDE_CODE_MESSAGING_SOCKET,
CLAUDE_CODE_MESSAGING_TOKEN`. In my own shell, `printenv` showed `AI_AGENT=claude-code_2-1-319_agent`,
`CLAUDE_PID=84195` and `CLAUDE_CODE_ENTRYPOINT=cli`.

**What is readable, for the same user:**

| target | identity (pid, ppid, pidversion, uniqueid, start, comm, path) | environment (`KERN_PROCARGS2`) |
|---|---|---|
| same uid, not a platform binary (node, claude, codex, VS Code helpers, our binaries) | yes | **yes**, full |
| same uid, Apple platform binary (`/bin/zsh`, `/bin/bash`, `/bin/sleep`) | yes | **hidden**: argv readable, env count 0 |
| another uid (`launchd`, `login`) | yes, through the flavor-17 fallback | no (`EINVAL`) |

The consequence: `CLAUDECODE=1` is set in the agent's shells but is visible only in non-platform descendants, such
as the `locket` CLI. Daemonized ancestors (tmux, screen, nohup, `Orca Helper` here) are legitimate. Their real
parent has exited, so `ppid` is 1 while `puniqueid` still names the dead parent. The walk labels that edge
`adopted`, and the chain still counts as complete. Failing closed on adoption would break every tmux user.

## 3. A stable identity for the session root (js/identity.mjs)

- `exec` keeps pid, uniqueid and start time, and **bumps pidversion**, in the audit token as well. Pidversion
  therefore means "the same program image", while uniqueid means "the same process".
- Reparenting changes ppid to 1, but `p_puniqueid` and `p_orig_ppidversion` keep the parent that exited. Nothing
  can choose a new parent: only launchd adopts.
- **Record for the root: `{pid, uniqueid, start}`.** Uniqueid is 64 bits and never reused within a boot, and flavor
  17 returns it for any uid. Start time (µs) comes from public API and serves as a cross-check, and it survives
  `exec` too. A reused pid matches neither.
- **Per-request check: no extra call.** A token is valid only when its root appears in the requester's verified
  chain (`insideSession` in `js/detect.mjs`). Each link of that chain is checked by uniqueid. A root that has exited
  cannot appear, because its children are adopted by launchd. Standalone checks, for example for the Sessions view,
  cost 0.65 µs in-process or about 2.7 ms through a helper spawn.

## 4. Exit detection for a non-child process (js/exitwatch.mjs, swift/ExitWatch.swift)

`kqueue` `EVFILT_PROC`/`NOTE_EXIT` works for any same-user process that is not our child. It can even be armed on
launchd (another uid). Measured from `kill` to the event arriving in Node: **0.142 ms p50, 0.194 ms p95**. One
watcher handled 100 concurrent watches. A pid that is already gone, a zombie, or a pid that now names another
process is reported `gone` at once. This is because the watcher arms the event first and then verifies uniqueid, so
there is no window where a reused pid gets watched instead.

**Recommendation: both.** Fold the watch into the helper's `watch` (line protocol below), so that the daemon revokes
a token, audits it, and updates the Sessions view as soon as the root exits. Keep the lazy check on every use as
the authority. If the watch is down, nothing is lost but timeliness.

## 5. Forgeability, honestly (js/forge.mjs)

Proven here, with SIP on and no entitlements:

- **No parent spoofing.** A process cannot choose its parent. Double-forking only moves it under launchd, which
  makes a token fail closed.
- **No inheritance through pid reuse.** Neither a reused root pid nor a reused peer pid matches: uniqueid and start
  differ, and so does pidversion, provided the identity was captured early.
- **Environment claims buy nothing.** An outsider with `CLAUDECODE=1` and `CLAUDE_PID=<root>` in its environment is
  still outside. A marker claim only restricts the claimant, because user grants stop covering it.
- **No `task_for_pid` without entitlements.** A same-user process without entitlements gets `KERN_FAILURE` when it
  calls `task_for_pid` on the agent, with no prompt. `task_name_for_pid` succeeds, but a name port allows inspection
  only. The Claude Code and Codex binaries use hardened runtime without `get-task-allow`. Homebrew `node`, and so an
  npm-installed agent, is not hardened: a debugger entitled by Apple can attach once the user authenticates as
  admin. That case was not run, because it prompts.
- **Fd hand-off follows the user of the socket.** The identity follows whoever last used the socket. A process
  inside the tree that gives its socket to an outsider either acts itself, or the outsider is the one identified.

What a same-user process **can** do:

- **Get code run inside the session tree.** Inside the tree, it passes every check. Ways in: the agent's own config
  (Claude Code hooks in `~/.claude/settings.json` or the repo's `.claude/`, MCP server definitions), files the
  agent's shells read (`~/.zshenv` for `zsh -c`), `PATH` shims, the repo's own scripts (`npm test` is inside the
  tree by design), or a prompt injection.
- **Read the token.** It can read the token from transcripts, and from the environment of a running `locket`
  process. That process is Homebrew node, not a platform binary, so `KERN_PROCARGS2` shows its environment to any
  same-user process (proven for node).
- **Escape agent detection.** An agent can double-fork, use `launchctl submit` or `open -a Terminal`, or run a
  renamed copy with its markers stripped. The double fork is proven: with grants unbound, user grants would then
  apply. Locket now binds each user grant to the shell session that approved it, so an escaped process, whose chain
  no longer contains that shell, is asked again. What remains: an unlisted agent started from that shell, and a
  command injected into it (AppleScript `do script`, `tmux send-keys`).

The net effect: binding raises the bar from "read a file" (transcripts, logs, the model provider) to "get code
executed inside this agent session". It is not a sandbox against malware running as the user.

## 6. Agent detection (js/agents.mjs, js/detect.mjs)

The daemon applies its rules to facts the helper reports. Kernel facts come first: `path` (`proc_pidpath`, which
resolves symlinks; with hard links it may report either name) and `comm` (the name of the file that was exec'd).
`argv0` is chosen by the parent, so it is only a hint. `script` is argv[1] for interpreters. Markers mark the
**descendants** of an agent, not the agent itself. The session root is the nearest ancestor (never the peer itself)
whose executable matches a rule.

| agent | executable forms | markers it sets for the commands it runs | status |
|---|---|---|---|
| Claude Code | native: `~/.local/share/claude/versions/<ver>` (comm is the **version**, `2.1.319`; argv0 `claude`); `~/.local/share/claude/ClaudeCode.app/Contents/MacOS/claude` (a hard link to the same binary, comm `claude`); VS Code extension: `~/.vscode/extensions/anthropic.claude-code-<ver>-darwin-arm64/resources/native-binary/claude`; npm: `node …/@anthropic-ai/claude-code/cli.js` | `CLAUDECODE=1`, `CLAUDE_CODE_ENTRYPOINT`, `AI_AGENT=claude-code_<ver>_agent`, `CLAUDE_PID=<pid of claude>` | verified locally: 29 running processes, a live chain, markers in the CLI's env and in the binary. npm form unverified |
| Codex CLI | `~/.codex/packages/standalone/releases/<ver>/bin/codex`, `~/.codex/packages/app-server-daemon/releases/<ver>/bin/codex`, `/Applications/ChatGPT.app/Contents/Resources/codex` (comm `codex`); npm `@openai/codex` | `CODEX_SANDBOX` (seatbelt), `CODEX_SANDBOX_NETWORK_DISABLED`, `CODEX_THREAD_ID` | executables verified (8 running, a child attributed to its codex). Markers found only in the binary's strings, not yet seen at runtime |
| Cursor agent (IDE) | none of its own: commands run under Cursor's helper processes | `CURSOR_AGENT=1` (also `CURSOR_SANDBOX`, `CURSOR_CONVERSATION_ID`) | verified in `Cursor.app/…/cursor-agent-exec/dist/main.js`; not run |
| cursor-agent CLI | `cursor-agent` | `CURSOR_AGENT=1` (presumed) | unverified (not installed) |
| Gemini CLI | `node …/@google/gemini-cli/…`, `gemini` | `GEMINI_CLI=1` | unverified (not installed) |
| aider | `python …/bin/aider` (comm `Python`/`python3.x`) | none known | unverified (not installed) |
| opencode | `opencode` (compiled binary), npm `opencode-ai` | `OPENCODE=1` (presumed) | unverified (not installed) |

`AI_AGENT` looks like a cross-vendor convention. Claude Code sets it; the Codex binary does not contain it.

Notes for the spec:

- A per-command shell sits between the agent and the CLI. Claude Code starts a fresh zsh for each Bash call, so
  "the requesting shell" would make a token last one command. When markers show an agent but no agent executable
  is in the chain (Cursor's IDE agent), either refuse `locket request` or bind the token to the peer's parent and
  say that it lasts one command. Spec decides.
- Display: show the rule's agent name (`claude`) rather than comm, which is `2.1.319`. Put the path in a detail
  line.

## Proposed JSON (helper → daemon)

`locket-helper peer` takes a request on stdin, `{"markers": ["CLAUDECODE=1", "AI_AGENT", …]}` (at most 32
specs: `NAME` matches when the variable is present, `NAME=VALUE` when it is exactly equal), and the socket as fd 3.
It answers with one line:

```json
{"type":"peer",
 "peer":{"pid":66342,"pidversion":24773598,"euid":502,"egid":20,"ruid":502,"rgid":20,"auid":502,"asid":100024},
 "chain":[
  {"pid":66342,"ppid":66341,"pidversion":24773598,"uniqueid":12989640,"puniqueid":12989639,"start":1794159759602981,
   "uid":502,"name":"node","comm":"node","path":"/opt/homebrew/Cellar/node@24/24.20.0/bin/node","argv0":"node",
   "script":"/opt/homebrew/lib/node_modules/locket/dist/cli/main.js","env":"read",
   "markers":["CLAUDECODE=1","CLAUDE_CODE_ENTRYPOINT","AI_AGENT"],"link":"peer"},
  {"pid":66341,"ppid":84195,"pidversion":24773596,"uniqueid":12989639,"puniqueid":12610619,"start":1794159759599562,
   "uid":502,"name":"zsh","comm":"zsh","path":"/bin/zsh","argv0":"/bin/zsh","env":"hidden","markers":[],"link":"parent"},
  {"pid":84195,"ppid":93217,"pidversion":24302457,"uniqueid":12610619,"puniqueid":11129989,"start":1794141246357487,
   "uid":502,"name":"2.1.319","comm":"2.1.319","path":"/Users/me/.local/share/claude/versions/2.1.319","argv0":"claude",
   "env":"read","markers":[],"link":"parent"},
  {"…":"…"},
  {"pid":1,"ppid":0,"pidversion":655,"uniqueid":1,"puniqueid":0,"start":1788009882954694,"uid":0,"name":"launchd",
   "comm":"launchd","path":"/sbin/launchd","env":"unreadable","markers":[],"link":"parent"}],
 "complete":true,"reason":null}
```

- `start` is microseconds since the epoch, from `pbi_start_tvsec*1e6 + pbi_start_tvusec`.
- `link` is one of:
  - `peer`: the first entry.
  - `parent`: verified by uniqueid.
  - `adopted`: launchd, which adopted the previous entry after its real parent exited.
- `complete: false` comes with a `reason`:
  - `peer_gone`: the client exited before the capture.
  - `pid_reused`: `chain[0]` no longer has the token's pidversion.
  - `link_broken`: a parent pid now names another process.
  - `too_deep`: more than 64 levels.
- Errors look like `{"type":"error","code":"peer_unavailable","errno":57,"message":"…"}`. Examples: the socket is
  not connected, fd 3 is missing or is not an `AF_UNIX` socket, or the private struct size does not match.
- Differences from the spike's output: the spike prints `env_count`/`args_errno` instead of `env`, and adds
  diagnostics (`alt`, `us`, `envnames`). Production drops all of those.
- `env`: `hidden` means "count 0 and a platform binary": you cannot tell it from a truly empty environment, so treat
  it as unknown. Environment values never leave the helper. `script` appears only for interpreters.

The daemon validates every field by hand, as `src/native/helper.ts` already does:
- integers and string lengths are bounded;
- `chain[0].pid` and `chain[0].pidversion` equal `peer.pid` and `peer.pidversion`;
- each `parent` link satisfies `child.ppid == parent.pid` and `child.puniqueid == parent.uniqueid`;
- `markers` is a subset of the specs it sent;
- `peer.euid` is its own uid.

## How it slots into production

**native/helper/** (Swift only; build.sh unchanged):

- `Sources/PeerIdentity.swift` (new): a port of `swift/PeerIdentity.swift`, about 270 lines. It covers the token
  from fd 3, the flavor 18 / 17 fallback, the walk, and marker matching. A copy of the real helper with this file
  added, plus a 7-line dispatch, builds and runs: that is the `a-prod` row.
- `Sources/main.swift`: `case peer` in `Subcommand`, plus usage. `Sources/Validation.swift`: the marker spec rules
  (at most 32, each `NAME` matching `[A-Za-z_][A-Za-z0-9_]*`, optionally `=VALUE`, 256 bytes at most).
- `Sources/Watch.swift`: after `ready`, read stdin lines on the main run loop:
  `{"op":"watch_pid","id":"…","pid":N,"uniqueid":U}` and `{"op":"unwatch_pid","id":"…"}`. Emit
  `{"type":"event","event":"proc_exit","id":"…","why":"exit"|"gone"}`. Use one `DispatchSource.makeProcessSource`
  (kqueue) per pid, armed and then verified, like `swift/ExitWatch.swift`. EOF still stops the watch.
- `Sources/Protocol.swift`: `protocolVersion` 2, the `peer` response type, the `proc_exit` event, and a version
  bump. Then update `README.md` and `test.sh`. A test needs a real Unix socket: create one with python3 or node and
  pass it as fd 3.

**src/native/helper.ts**:

- `call()` gains an optional socket that becomes `stdio[3]`. On `close`, it calls `socket.resume()` unless the
  socket is destroyed.
- New `Helper.peer(socket, markers): Promise<PeerAnswer | HelperFailure>`, with a 5 s deadline. A timeout,
  malformed answer or crash is `internal`, which means fail closed. Add `HELPER_PROTOCOL = 2`.
- `watch()`: `HelperWatch` gains `watchPid(id, pid, uniqueid)` / `unwatchPid(id)` and an `onProcExit(id, why)`
  callback. Add `proc_exit` handling next to `WATCH_EVENTS`.
- `test/fixtures/fake-helper` answers `peer` with a canned chain (`FAKE_HELPER_PEER`) and accepts `watch_pid`
  lines, so that tests can exercise tokens and agent detection with `LOCKET_HELPER=none` semantics unchanged.
- `helper-hashes.ts` is regenerated by build.sh as today.

**Daemon (for the spec; `src/agent/server.ts`)**:

- In the connection's `data` handler, as soon as the request line is parsed and its type needs identity, start
  `helper.peer(socket, settings.agent_markers)` and attach the promise to the request. `handle()` awaits it inside
  the mutex.
- On `request`, record `{pid, uniqueid, start, name, path}` of the root that `classify` chose. On every
  token-bearing `run`, require `insideSession`.
- Before a user grant covers a request, require a complete chain with no agent.
- A request that sat in the queue for a long time (more than 1 s) may re-run `peer` and require the same
  `(pid, pidversion)`. This is optional hardening; the early capture is what matters.
- Agent rules and marker specs live in settings (`agent_executables`, `agent_markers`). The defaults are in
  `js/detect.mjs`.

**Cost per request:**
- `list`, `status`, `lock`, `grants`: 0.
- `run`, `request`, writes a grant would cover: one helper spawn, 3.4 ms p50, 3.8 ms p95 (4-8 ms p95 under heavy
  load), plus the 0.14 ms SHA-256 pin check.
- Exit watch: nothing per request. About 0.15 ms from an exit to the daemon.

**Failure modes (all fail closed):**

| failure | daemon behavior |
|---|---|
| no helper (`LOCKET_HELPER=none`, no package, hash mismatch) | `request` errors ("agent tokens need the native helper"). A presented token is an error. User grants do not cover the request (possibly an agent): fresh approval, which means the passphrase when Touch ID is also unavailable. |
| helper times out, crashes or answers malformed | same as no helper, for that request; logged by code only |
| `peer_gone` before the capture | the client left; the request is skipped (`client_gone`) |
| `complete: false` (`pid_reused`, `link_broken`, `too_deep`) | agent "unknown": token refused, user grants do not cover |
| a future macOS changes the private struct sizes | every chain `EINVAL` means fail closed, and run.sh's chain checks go red. Fallback: public `(pid, start)` with `PROC_PIDTBSDINFO`/`kinfo_proc`, links checked by `parent.start <= child.start` |
| the `watch` is not running | tokens still expire lazily: the chain check refuses an exited root |

## Open risks

- **Private API.** `proc_pidinfo` flavors 17 and 18 (`proc_uniqidentifierinfo`: uniqueid, puniqueid, p_idversion)
  are private. They have been stable since 10.7, the two `int32` fields since macOS 13. Every call checks the size,
  and the public fallback is described above. The `last_pid` behavior of `LOCAL_PEERTOKEN` is undocumented, but the
  capture-early rule is correct under either behavior.
- **Node specifics.** Pausing a socket passed in stdio, and `socket._handle.fd`, were verified on Node 24.20. Pin
  both with a daemon test.
- **Agent detection is advisory.** It is defeated by double forks, launchd, AppleScript-driven terminals, renamed
  binaries and stripped markers, and markers are invisible in the agents' own `/bin/zsh`. "User grants never cover
  agents" holds only for agents that do not evade. Tokens are unaffected: escaping the tree only makes them fail.
  User grants are now bound to the approving shell session the same way, so escaping the tree loses them too.
- **Same-user code execution inside the session** defeats the binding (§5). So does reading `LOCKET_TOKEN` from a
  running `locket` process's environment and then getting code into the tree.
- **Sandboxed agents** (Codex seatbelt, `CURSOR_SANDBOX`) may be unable to connect to the daemon's socket at all.
  That is a v1 concern. The chain is read by the daemon's unsandboxed helper, so it is not affected.
- **Unverified agents.** Gemini CLI, aider, opencode and the cursor-agent CLI are not installed. Codex's markers
  were seen only in its binary, and Cursor's IDE agent only in its JS bundle. [MANUAL.md](MANUAL.md) has the steps.
- **x86_64** builds and runs under Rosetta with the same struct layout; real Intel hardware is untested. Pid cycles
  took 33-42 s here, about 2.5k-3k forks/s. That is still about four orders of magnitude above the capture window.

## Files

| path | what |
|---|---|
| `c/peercore.{h,c}` | the core in C: token, process info (flavor 18, with the flavor-17 fallback for any uid), procargs/markers, verified walk, JSON |
| `c/peer-exe.c` | (a) in C: socket as fd 3, or `--pid` |
| `c/peer-serve.c` | (b) Node IPC channel receiver (NODE_HANDLE / ACK / NODE_SOCKET_*) |
| `c/addon.c` | (c) N-API: `token(fd)`, `peer(fd, markers)`, `chain(pid, pv, markers)`, `info(pid)` |
| `c/probe.c` | experiments: exec, orphan, task_for_pid, connect modes, pid cycling, zombie |
| `swift/PeerIdentity.swift` | production-shaped `peer` (port this into native/helper) |
| `swift/ExitWatch.swift`, `swift/main.swift` | kqueue exit watcher prototype; `peer-helper peer\|chain\|exit-watch` |
| `js/detect.mjs` | daemon-side rules: `agentOf`, `classify`, `insideSession` (port to TypeScript) |
| `js/bench.mjs`, `semantics.mjs`, `chain.mjs`, `identity.mjs`, `exitwatch.mjs`, `forge.mjs`, `agents.mjs` | the checks run.sh runs (1a, 1b, 2, 3, 4, 5, 6) |
| `js/whoami.mjs` | for MANUAL.md: what the daemon would see from here |
| `build.sh`, `run.sh` | build into `.build/` (gitignored); run every check |
