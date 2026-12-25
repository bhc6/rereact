import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { digest } from '../native/policy.mjs'
import { run } from './invariance_run.mjs'
import { options } from './invariance_transfer.mjs'

const [mode, dest] = process.argv.slice(2)
if (mode === 'prepare') {
  const source = 'results/invariance-transfer-long'
  const registration = readFileSync(join(source, 'registration.json'))
  const seal = JSON.parse(readFileSync(join(source, 'seal.json')))
  const input = readFileSync(join(source, 'input.json'))
  const plan = JSON.parse(registration)
  assert.equal(digest(registration), seal.registration)
  assert.equal(digest(readFileSync(join(source, 'events.jsonl'))), seal.events)
  assert.equal(digest(input), plan.input)
  for (const name of ['examples/invariance_rotation.mjs', 'examples/invariance_rotation.py'])
    plan.files[name] = digest(readFileSync(name))
  plan.parent = seal
  plan.followup = 'Post hoc 192-token label rotation. All four decoded candidates must be correct. ' +
    'Reuse original and reverse. Normal stop and unique identifier, count all tasks, no exclusions. ' +
    'Compare to constrained all-four, also count unchanged raw letters. No independent holdout.'
  mkdirSync(dest)
  writeFileSync(join(dest, 'registration.json'), JSON.stringify(plan, null, 2))
  writeFileSync(join(dest, 'input.json'), input)
} else if (mode === 'run') {
  await run(dest, t => {
    const { rename, both } = options(t)
    return { rename, both }
  })
} else throw Error('Expected prepare or run')
