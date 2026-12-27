/**
 * Denied variable names (ARCHITECTURE §3, src/denied-names.ts): the list itself. The agent, the vault, the CLI, the
 * import parser and `locket run` are tested where they apply it (agent.test.ts, vault.test.ts, cli-a.test.ts,
 * import-file.test.ts, spawn.test.ts).
 */
import { describe, it, expect } from 'vitest'
import {
  DENIED_ENV_NAMES, DENIED_ENV_NAMES_ANY_CASE, DENIED_ENV_PREFIXES, DENIED_NAME_RULE, deniedEnvName, deniedNameMessage,
} from '../src/denied-names.js'
import { NAME_RE, RESERVED_NAME_PREFIX } from '../src/types.js'

describe('deniedEnvName', () => {
  it('refuses the variables that change how programs start, each with a reason', () => {
    for (const name of [
      'PATH', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'BASH_ENV', 'ZDOTDIR',
      'SHELLOPTS', 'BASHOPTS', 'PS4', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'RUBYOPT', 'RUBYLIB', 'PERL5OPT',
      'PERL5LIB', 'PERLLIB', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
      'LD_AUDIT', 'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_PROXY_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_EXEC_PATH',
      'GIT_SSL_NO_VERIFY', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE',
      'REQUESTS_CA_BUNDLE',
      // Startup files and configuration under them; commands run on output.
      'HOME', 'XDG_CONFIG_HOME', 'PAGER', 'GIT_PAGER', 'GIT_EXTERNAL_DIFF',
      // Prefixes.
      'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'DYLD_', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS',
    ]) {
      const why = deniedEnvName(name)
      expect(why, name).not.toBeNull()
      expect(why!.length, name).toBeGreaterThan(10)
    }
    expect(deniedEnvName('PATH')).toBe('it chooses which programs run')
    expect(deniedEnvName('DYLD_INSERT_LIBRARIES')).toBe('macOS loads extra or replacement libraries into programs from it')
    expect(deniedEnvName('HOME')).toBe('zsh runs the .zshenv file there, and git reads the .gitconfig file there, which can make git run programs')
    expect(deniedEnvName('GIT_EXTERNAL_DIFF')).toBe('git diff runs it as a command')
  })

  it("npm's script_shell and node_options settings in every letter case npm reads them", () => {
    for (const name of [
      'NPM_CONFIG_SCRIPT_SHELL', 'npm_config_script_shell', 'Npm_Config_Script_Shell', 'npm_CONFIG_script_SHELL',
      'NPM_CONFIG_NODE_OPTIONS', 'npm_config_node_options', 'Npm_Config_Node_Options',
    ]) {
      expect(deniedEnvName(name), name).toMatch(/^npm reads it in any letter case and /)
    }
    expect(deniedEnvName('npm_config_script_shell')).toBe('npm reads it in any letter case and runs package scripts with the program it names')
    expect(deniedEnvName('NPM_CONFIG_NODE_OPTIONS')).toBe('npm reads it in any letter case and passes it to package scripts as NODE_OPTIONS, which can load code')
    // npm keeps a leading `_` of the setting, so this is another setting; the other npm settings stay allowed.
    for (const name of ['npm_config__script_shell', 'npm_config_scriptshell', 'NPM_CONFIG_REGISTRY', 'npm_config_registry', 'npm_config_script_shell_x']) {
      expect(deniedEnvName(name), name).toBeNull()
    }
  })

  it("npm's git, node_gyp, strict_ssl, ca and cafile settings in every letter case", () => {
    const reasons: [string[], string][] = [
      [['NPM_CONFIG_GIT', 'npm_config_git', 'Npm_Config_Git'], 'runs the program it names for git commands'],
      [['NPM_CONFIG_NODE_GYP', 'npm_config_node_gyp', 'Npm_Config_Node_Gyp'], 'runs the file it names with Node when a package script runs node-gyp'],
      [['NPM_CONFIG_STRICT_SSL', 'npm_config_strict_ssl', 'npm_Config_STRICT_ssl'], 'stops checking TLS certificates when it is false'],
      [['NPM_CONFIG_CA', 'npm_config_ca', 'Npm_Config_Ca'], 'trusts the certificates it holds'],
      [['NPM_CONFIG_CAFILE', 'npm_config_cafile', 'Npm_Config_CaFile'], 'trusts the certificates in the file it names'],
    ]
    for (const [names, why] of reasons) {
      for (const name of names) expect(deniedEnvName(name), name).toBe(`npm reads it in any letter case and ${why}`)
    }
    expect([...DENIED_ENV_NAMES_ANY_CASE.keys()].sort()).toEqual([
      'npm_config_ca', 'npm_config_cafile', 'npm_config_git', 'npm_config_node_gyp', 'npm_config_node_options',
      'npm_config_script_shell', 'npm_config_strict_ssl',
    ])
    // Other npm settings (npm keeps a leading `_`, and `strictssl` or `ca_file` are not these settings) stay allowed.
    for (const name of [
      'npm_config__git', 'npm_config_strictssl', 'npm_config_ca_file', 'npm_config_cache', 'npm_config_cert', 'npm_config_git_tag_version',
      'NPM_CONFIG_USERCONFIG', 'npm_config_editor', 'NPM_CONFIG_PROXY',
    ]) {
      expect(deniedEnvName(name), name).toBeNull()
    }
  })

  it('allows ordinary configuration and secrets: NODE_ENV, proxies, LaunchDarkly keys, other cases of a case-sensitive denied name', () => {
    for (const name of [
      'NODE_ENV', 'APP_ENV', 'ENV', 'EDITOR', 'VISUAL', 'GIT_EDITOR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NPM_TOKEN',
      'NPM_CONFIG_REGISTRY', 'LD_SDK_KEY', 'LD_CLIENT_SIDE_ID', 'LDFLAGS', 'DATABASE_URL', 'GITHUB_TOKEN', 'GIT_AUTHOR_NAME',
      'Path', 'path', 'node_options', 'Home', 'home', 'pager', 'MY_PATH', 'PATH_PREFIX', 'XDYLD_X', 'PYTHONPATH2', 'HOME_URL',
      // Never the prototype of a plain object.
      'constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf',
    ]) {
      expect(deniedEnvName(name), name).toBeNull()
    }
  })

  it('every listed name is a valid entry name (so it is the list, not NAME_RE, that refuses it), and none is reserved', () => {
    for (const name of DENIED_ENV_NAMES.keys()) {
      expect(NAME_RE.test(name), name).toBe(true)
      expect(name.startsWith(RESERVED_NAME_PREFIX), name).toBe(false)
    }
    for (const name of DENIED_ENV_NAMES_ANY_CASE.keys()) {
      expect(NAME_RE.test(name), name).toBe(true)
      expect(name, 'stored lowercase, compared lowercased').toBe(name.toLowerCase())
    }
    for (const prefix of DENIED_ENV_PREFIXES.keys()) expect(NAME_RE.test(prefix), prefix).toBe(true)
    expect(DENIED_ENV_NAMES.has('NODE_ENV')).toBe(false)
  })

  it('the message names the variable, the reason and the rule', () => {
    expect(deniedNameMessage('PATH', 'it chooses which programs run')).toBe(`PATH cannot be a secret name: it chooses which programs run\n${DENIED_NAME_RULE}`)
    expect(deniedNameMessage('NODE_OPTIONS', 'x', 'inject_as variable')).toBe(`NODE_OPTIONS cannot be an inject_as variable: x\n${DENIED_NAME_RULE}`)
  })
})
