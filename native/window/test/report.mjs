// Reads the selftest JSON lines on stdin; prints "PASS|FAIL <check>  <short detail>" and appends "PASS|FAIL <check>"
// to the results file. Non-check lines go to the raw log only. Usage: report.mjs <results file> <raw log>
import fs from 'node:fs'
import readline from 'node:readline'

const [results, raw] = process.argv.slice(2)
const rl = readline.createInterface({ input: process.stdin })
for await (const line of rl) {
  fs.appendFileSync(raw, line + '\n')
  let o
  try { o = JSON.parse(line) } catch { continue }
  if (typeof o.check !== 'string') continue
  const verdict = o.ok ? 'PASS' : 'FAIL'
  let d = JSON.stringify(o.detail ?? {})
  if (d.length > 170) d = d.slice(0, 167) + '...'
  console.log(`${verdict}  ${o.check}  ${d}`)
  fs.appendFileSync(results, `${verdict} ${o.check}\n`)
}
