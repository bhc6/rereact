import { dataset, revision } from './fix_tasks.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { observeExamples } from '../native/example-check.mjs'

const rows = dataset(process.argv[2] ?? 'results/humanevalpack-fix-js.jsonl')
const summary = { matched: 0, mismatch: 0, unparsed: 0, unknown: 0 }
const details = []
for (const row of rows) {
  const spec = documentedCalls(row.prompt + row.buggy_solution)
  const id = row.task_id
  if (!spec) {
    summary.unparsed++
    details.push({ id, status: 'unparsed' })
    continue
  }
  let reason = 'unsupported'
  const observed = await observeExamples(spec.name, row.prompt + row.canonical_solution,
    spec.examples, AbortSignal.timeout(2000), issue => { reason = issue })
  if (!observed) {
    summary.unknown++
    details.push({ id, status: 'unknown', reason })
    continue
  }
  const differences = observed.flatMap(({ passed, actual }, index) =>
    passed ? [] : [{ ...spec.examples[index], actual }])
  if (differences.length) {
    summary.mismatch++
    details.push({ id, status: 'mismatch', differences })
  } else {
    summary.matched++
  }
}
console.log(JSON.stringify({ revision, node: process.version, total: rows.length, summary, details }, null, 2))
