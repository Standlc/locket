# Manual steps (need a person or another agent; not run by run.sh)

All of these are read-only. They show no window and write nothing outside `native/spike-peer/.build/`. Run
`native/spike-peer/build.sh` once first. In each case, paste the output of `js/whoami.mjs` into the README's section 6
table. The script prints the verified chain, the marker specs that match on each process, the agent-like variable
**names** it finds (never values), and the resulting classification.

1. **Codex CLI.** In a `codex` session in this repo, ask the agent to run
   `node native/spike-peer/js/whoami.mjs`. Expected: `agent=codex`, with the root being the `codex` process. Note
   which of `CODEX_SANDBOX` and `CODEX_THREAD_ID` match on the `node` line. If the command fails inside Codex's
   sandbox, write that down too: in production the chain is read by the daemon's helper, which is not sandboxed.
   What the sandbox would affect is whether the CLI can reach the socket at all.
2. **Cursor IDE agent.** In Cursor's agent chat, ask the agent to run the same command. Expected: `CURSOR_AGENT=1`
   matches on the `node` line, and no executable root is found (`via=marker`). Record which Cursor helper process
   sits above the shell.
3. **cursor-agent CLI, Gemini CLI, aider, opencode.** Install each one, start a session, and ask the agent to run
   the command. Record the executable path and comm of the agent process, and the markers that match. Then update
   `AGENT_RULES` in `js/detect.mjs`.
4. **Claude Code in its other install forms:** the npm package (`node …/@anthropic-ai/claude-code/cli.js`) and the
   VS Code extension's binary. Expected: `agent=claude` in both. For the npm form, the root is a `node` process whose
   `script` matches `@anthropic-ai/claude-code`.
5. **Your own terminals, with no agent:** Terminal.app, iTerm2, and a tmux pane in each. Expected: `agent=null`.
   The chain goes through `login` (uid 0, link `parent`), and inside tmux there is an `adopted` edge at the tmux
   server.
6. **Only if approach (c) is ever chosen:** with the hardened Node from nodejs.org,
   `node -e "require('./native/spike-peer/.build/peer.node')"` must load. This needs
   `com.apple.security.cs.disable-library-validation` on that Node binary.
