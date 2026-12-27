/**
 * Variable names that `locket run` never sets (ARCHITECTURE §3 "Denied variable names"). Browser-safe: the agent, the
 * CLI and the window's import preview share this list. Owner: core.
 *
 * An entry name is the variable the child of `locket run` receives, and an environment's `inject_as` is one more. A
 * few variables do not configure the program but control what code runs: which executable runs, which code a runtime
 * loads before the program's own, where programs read startup files and configuration, which commands they run to
 * page or diff their output, which certificates TLS trusts. A value stored under such a name would act on every
 * program `locket run` starts, and on the programs those start, with whatever the value says. So:
 * - the agent refuses to create an entry with a denied name (set without replace, import, rename, copy, update_entry
 *   renaming or moving an entry) and to set a denied `inject_as` (env_add, env_update). It is the authority; the CLI
 *   and the import parser check the same list earlier, before a value is read or a panel shown;
 * - `run` refuses an environment that holds an entry with a denied name, or whose `inject_as` is denied (both possible
 *   in a vault written before this list existed), naming the entry and how to fix it: `locket mv` and `locket rm`
 *   still work on such an entry, and so does editing it in place;
 * - reading the vault never applies the list (vaultFileProblem does not): an older vault opens and keeps working.
 *
 * Matching is exact and case-sensitive, as macOS environment variables are, except for the npm settings of
 * DENIED_ENV_NAMES_ANY_CASE, which npm reads under any letter case of the name. The list covers variables that common
 * developer tools read at startup or run as commands. It is a guard against a mistaken or misleading name, not a
 * sandbox: a program run with secrets can do anything with them, and a name left off the list can still make a
 * program run code.
 *
 * Allowed on purpose, because people commonly store them as configuration, each with its risk:
 * - NODE_ENV and similar mode settings: a program may turn off checks or print more in a development mode.
 * - HTTP_PROXY, HTTPS_PROXY, ALL_PROXY (often with credentials in them): programs send traffic through the proxy
 *   named, which sees plain HTTP traffic and which hosts are reached.
 * - npm_config_* other than the ones in DENIED_ENV_NAMES_ANY_CASE (NPM_CONFIG_REGISTRY, …): npm reads each as a
 *   setting. Some point npm at more configuration, such as npm_config_userconfig, whose file can set any of the
 *   refused settings. npm_config_registry chooses the server npm downloads packages from, and `npm install` runs
 *   those packages' install scripts. Others name programs that npm runs for some commands, such as npm_config_editor
 *   for `npm edit`.
 * - ENV (many apps use it for their environment name): interactive POSIX shells run the file it names.
 * - EDITOR, VISUAL, GIT_EDITOR: git and other programs run the value as a command when they open an editor, such as
 *   `git commit` without -m.
 * - LD_* other than LD_PRELOAD, LD_LIBRARY_PATH and LD_AUDIT (LaunchDarkly keys are commonly LD_SDK_KEY): macOS's
 *   loader ignores LD_*, and the three listed are the Linux loader's code-loading ones.
 */

/** Exact names, each with why it is refused (completes "NAME cannot be a secret name: …"). */
export const DENIED_ENV_NAMES: ReadonlyMap<string, string> = new Map([
  // Which program runs.
  ['PATH', 'it chooses which programs run'],
  // Shells: files and options read before a script's first line.
  ['BASH_ENV', 'bash runs the file it names before every script'],
  ['ZDOTDIR', 'zsh reads its startup files, .zshenv included, from there'],
  ['SHELLOPTS', 'bash takes options from it, such as xtrace'],
  ['BASHOPTS', 'bash takes options from it'],
  ['PS4', 'bash and zsh expand it, command substitutions included, before each traced command'],
  // Node.
  ['NODE_OPTIONS', 'Node loads code from its --require and --import options'],
  ['NODE_PATH', 'Node looks up modules there'],
  ['NODE_EXTRA_CA_CERTS', 'Node trusts the certificates it names'],
  ['NODE_TLS_REJECT_UNAUTHORIZED', 'Node stops checking TLS certificates when it is 0'],
  // Python, Ruby, Perl, Java.
  ['PYTHONPATH', 'Python looks up modules there'],
  ['PYTHONHOME', 'Python loads its standard library from there'],
  ['PYTHONSTARTUP', 'interactive Python runs the file it names first'],
  ['RUBYOPT', 'Ruby takes options from it, such as -r to load code'],
  ['RUBYLIB', 'Ruby looks up libraries there'],
  ['PERL5OPT', 'Perl takes options from it, such as -M to load code'],
  ['PERL5LIB', 'Perl looks up modules there'],
  ['PERLLIB', 'Perl looks up modules there'],
  ['JAVA_TOOL_OPTIONS', 'the JVM takes options from it, such as -javaagent to load code'],
  ['JDK_JAVA_OPTIONS', 'the JVM takes options from it, such as -javaagent to load code'],
  ['_JAVA_OPTIONS', 'the JVM takes options from it, such as -javaagent to load code'],
  // The Linux loader (Linux programs and containers started from the child).
  ['LD_PRELOAD', 'the Linux loader loads the libraries it names into every program'],
  ['LD_LIBRARY_PATH', 'the Linux loader looks up libraries there first'],
  ['LD_AUDIT', 'the Linux loader loads the libraries it names into every program'],
  // Git and ssh: programs they run.
  ['GIT_SSH_COMMAND', 'git runs it to connect over SSH'],
  ['GIT_SSH', 'git runs it to connect over SSH'],
  ['GIT_PROXY_COMMAND', 'git runs it to connect'],
  ['GIT_ASKPASS', 'git runs it to ask for credentials'],
  ['SSH_ASKPASS', 'ssh runs it to ask for credentials'],
  ['GIT_EXEC_PATH', 'git runs its subcommands from there'],
  // Home and configuration directories: startup files and configuration that can run programs.
  ['HOME', 'zsh runs the .zshenv file there, and git reads the .gitconfig file there, which can make git run programs'],
  ['XDG_CONFIG_HOME', 'git reads its git/config file from there, which can make git run programs'],
  // Commands programs run on their output.
  ['PAGER', 'git and man run it as a command to show their output'],
  ['GIT_PAGER', 'git runs it as a command to show its output'],
  ['GIT_EXTERNAL_DIFF', 'git diff runs it as a command'],
  // TLS trust.
  ['GIT_SSL_NO_VERIFY', 'git stops checking TLS certificates'],
  ['GIT_SSL_CAINFO', 'git trusts the certificates it names'],
  ['GIT_SSL_CAPATH', 'git trusts the certificates it names'],
  ['SSL_CERT_FILE', 'OpenSSL-based programs trust the certificates it names'],
  ['SSL_CERT_DIR', 'OpenSSL-based programs trust the certificates it names'],
  ['CURL_CA_BUNDLE', 'curl trusts the certificates it names'],
  ['REQUESTS_CA_BUNDLE', 'Python requests trusts the certificates it names'],
])

/**
 * Lowercase names refused in any letter case. npm reads its configuration from every variable whose name starts with
 * npm_config_ in any case (NPM_CONFIG_SCRIPT_SHELL, npm_config_script_shell and Npm_Config_Script_Shell all set
 * script-shell): the rest of the name, lowercased with `_` read as `-`, is the setting.
 */
export const DENIED_ENV_NAMES_ANY_CASE: ReadonlyMap<string, string> = new Map([
  // Programs and code npm runs.
  ['npm_config_script_shell', 'npm reads it in any letter case and runs package scripts with the program it names'],
  ['npm_config_node_options', 'npm reads it in any letter case and passes it to package scripts as NODE_OPTIONS, which can load code'],
  ['npm_config_git', 'npm reads it in any letter case and runs the program it names for git commands'],
  ['npm_config_node_gyp', 'npm reads it in any letter case and runs the file it names with Node when a package script runs node-gyp'],
  // TLS trust.
  ['npm_config_strict_ssl', 'npm reads it in any letter case and stops checking TLS certificates when it is false'],
  ['npm_config_ca', 'npm reads it in any letter case and trusts the certificates it holds'],
  ['npm_config_cafile', 'npm reads it in any letter case and trusts the certificates in the file it names'],
])

/** Prefixes: every name starting with one is refused. */
export const DENIED_ENV_PREFIXES: ReadonlyMap<string, string> = new Map([
  // DYLD_INSERT_LIBRARIES, DYLD_LIBRARY_PATH, DYLD_FRAMEWORK_PATH, …: honoured by every program that is not hardened.
  ['DYLD_', 'macOS loads extra or replacement libraries into programs from it'],
  // GIT_CONFIG, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG_COUNT / _KEY_n / _VALUE_n, GIT_CONFIG_PARAMETERS.
  ['GIT_CONFIG', 'git reads configuration from it, and configuration can make git run programs'],
])

/** Why `name` may not be an entry name or an inject_as variable, or null when it may. */
export function deniedEnvName(name: string): string | null {
  const exact = DENIED_ENV_NAMES.get(name) ?? DENIED_ENV_NAMES_ANY_CASE.get(name.toLowerCase())
  if (exact !== undefined) return exact
  for (const [prefix, why] of DENIED_ENV_PREFIXES) {
    if (name.startsWith(prefix)) return why
  }
  return null
}

/** The second line of every refusal. */
export const DENIED_NAME_RULE = 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust'

/** `PATH cannot be a secret name: it chooses which programs run` and the rule. */
export function deniedNameMessage(name: string, why: string, what: 'secret name' | 'inject_as variable' = 'secret name'): string {
  return `${name} cannot be ${what === 'secret name' ? 'a secret name' : 'an inject_as variable'}: ${why}\n${DENIED_NAME_RULE}`
}
