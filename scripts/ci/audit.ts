/**
 * Audit gate of the CI (D-064). It fails on any high or critical advisory, with two levels:
 * - dependencies shipped in the application: no exception at all;
 * - the whole tree, build tooling included: only the packages of ACCEPTED, for a high advisory,
 *   each with the reason it cannot be fixed yet. A critical advisory always fails.
 *
 * Usage: npx tsx scripts/ci/audit.ts
 */
import { spawnSync } from 'node:child_process'

type Severity = 'info' | 'low' | 'moderate' | 'high' | 'critical'

interface Advisory {
  title: string
  url: string
}

interface Vulnerability {
  name: string
  severity: Severity
  via: (string | Advisory)[]
}

interface AuditReport {
  error?: { summary?: string }
  vulnerabilities?: Record<string, Vulnerability>
}

/** To remove as soon as a fixed version can be installed. */
const ACCEPTED = new Map<string, string>([
  [
    'tar',
    'electron-builder 26 and node-gyp 13 require tar 7, every tar 7 release is affected, and tar 8 drops the stream API node-gyp uses. Build tooling only.',
  ],
])

const BLOCKING: ReadonlySet<Severity> = new Set(['high', 'critical'])

function audit(extraArgs: string[]): Vulnerability[] {
  // One command line through a shell: npm is npm.cmd on Windows, which Node does not spawn
  // without one. The arguments are constants of this file.
  const run = spawnSync(['npm audit --json', ...extraArgs].join(' '), { encoding: 'utf8', shell: true })
  if (run.error) throw run.error
  // trim() also drops a byte order mark, which JSON.parse rejects.
  const report = JSON.parse(run.stdout.trim()) as AuditReport
  if (report.error || !report.vulnerabilities) {
    throw new Error(`npm audit gave no report: ${report.error?.summary ?? run.stderr}`)
  }
  return Object.values(report.vulnerabilities).filter((v) => BLOCKING.has(v.severity))
}

function isAccepted(v: Vulnerability): boolean {
  if (v.severity === 'critical') return false
  if (ACCEPTED.has(v.name)) return true
  // A package flagged only because it depends on an accepted one.
  return v.via.every((x) => typeof x === 'string' && ACCEPTED.has(x))
}

function describe(v: Vulnerability): string {
  const causes = v.via.map((x) => (typeof x === 'string' ? `through ${x}` : `${x.title} ${x.url}`))
  return [`${v.name} (${v.severity})`, ...causes.map((c) => `  ${c}`)].join('\n')
}

const shipped = audit(['--omit=dev'])
const all = audit([])
const blocking = [...shipped, ...all.filter((v) => !isAccepted(v) && !shipped.some((s) => s.name === v.name))]

for (const [name, reason] of ACCEPTED) {
  if (all.some((v) => v.name === name)) console.log(`Accepted: ${name}. ${reason}`)
  else console.warn(`The exception for ${name} is no longer needed: remove it from scripts/ci/audit.ts.`)
}

if (blocking.length > 0) {
  console.error(`High or critical advisories:\n${blocking.map(describe).join('\n')}`)
  process.exitCode = 1
} else {
  console.log('No high or critical advisory left to handle.')
}
