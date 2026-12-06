/**
 * TEAM: the Apple Team ID the release is signed with (docs/electron-app.md §5). Committed as null; scripts/build-app.mjs
 * stamps the team and PACKAGED in the staged bundle's dist/native/signing.js using the signing identity. null means no release trust: findHelper finds no bundled
 * helper (fail closed), and the helper built without TEAM refuses the release launcher check.
 *
 * Also the code requirement text both sides use, and the `/usr/bin/codesign` command that checks one.
 */
export const SIGNING_TEAM: string | null = null
/** Stamped in every staged CLI, including ad hoc builds. Independent of user environment and install path. */
export const PACKAGED = false

/** A Team ID: 10 uppercase alphanumerics. */
export const TEAM_ID_RE = /^[A-Z0-9]{10}$/

export const CODESIGN = '/usr/bin/codesign'

/** `anchor apple generic and certificate leaf[subject.OU] = "TEAM" and identifier "ID"`; null for a malformed input. */
export function codeRequirement(identifier: string, team: string): string | null {
  if (!TEAM_ID_RE.test(team) || !/^[A-Za-z0-9.-]{1,128}$/.test(identifier)) return null
  return `anchor apple generic and certificate leaf[subject.OU] = "${team}" and identifier "${identifier}"`
}

/** argv for `/usr/bin/codesign --verify --strict -R '=<requirement>' FILE` (§5.3); null for a malformed input. */
export function codesignVerifyArgs(file: string, identifier: string, team: string): string[] | null {
  const requirement = codeRequirement(identifier, team)
  if (requirement === null || !file.startsWith('/')) return null
  return ['--verify', '--strict', '-R', `=${requirement}`, file]
}
