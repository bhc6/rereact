import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { digest } from '../native/policy.mjs'
import { run, prompts } from './invariance_run.mjs'
import { options } from './invariance_transfer.mjs'

export function controls(t) {
  if (t.choices) {
    const { flat, flip } = options(t)
    return { flat, flip }
  }
  const { key, split, flat } = prompts(t)
  return { key, split, flat }
}
const [, , mode, source, out] = process.argv
if (import.meta.main && mode === 'prepare') {
  const prior = readFileSync(join(source,'registration.json'))
  const p = JSON.parse(prior)
  mkdirSync(out)
  writeFileSync(join(out,'input.json'),readFileSync(join(source,'input.json')))
  for (const f of ['examples/invariance_budget.mjs','examples/invariance_transfer.mjs','examples/invariance_budget.py'])
    p.files[f] = digest(readFileSync(f))
  p.source = digest(prior)
  p.limit = 192
  p.followup = 'Exploratory budget control. Flat vs split on synthetic trials, original vs reverse on transfer. ' +
    'Same prompt and seed. Selection metrics: all queries with unique identifier extracted on normal stop, ' +
    'both-correct cluster pairs, strict, and conditional on both valid (descriptive). No exclusion from main score.'
  writeFileSync(join(out,'registration.json'),JSON.stringify(p,null,2))
} else if (import.meta.main && mode === 'run') await run(source,controls)
