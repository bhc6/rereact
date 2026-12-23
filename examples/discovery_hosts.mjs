import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { blind, hash, lines } from './fix_docs.mjs'
import { inputHash } from './fix_docs_native.mjs'
import { verifyDocs } from './fix_docs_score.mjs'
import { dataset } from './fix_tasks.mjs'
import { predictions } from './pi_docs_score.mjs'

const cwd = realpathSync.native('results/fix-docs164')
assert.equal(hash(join(cwd, 'input.jsonl')), inputHash)
assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
const tasks = lines(join(cwd, 'input.jsonl'))
const hosts = {
  dsh: await predictions('results/docs-native164', 'rereact-local', tasks, true, {
    events: 'e8d490f928c2efb15ad5b036e709bbd5dc62f7ff8c67d27aedd47ad630b520d5',
    protocol: '3eeac7d91135ebcd12866b15d72e0e673b048a26d70bb88e55b0c35fef1b22d9' }),
  pi: await predictions('results/pi-native164', 'rereact-local', tasks, false, {
    events: '1499abeff434a422c36801facecae9fe764d63d51d2bbec3c497d48ef16a9fdc',
    protocol: 'bca9c8960990d998b69a5623a21634001e228d2d5cd669d82debdf875b4f077b' }),
}
const data = dataset('results/humanevalpack-fix-js.jsonl')
assert.equal(digest(blind(data)), inputHash)
const rows = []
for (const [index, sample] of data.entries()) {
  assert(verifyDocs(cwd, sample, sample.prompt + sample.canonical_solution))
  for (const [arm, host] of Object.entries(hosts)) {
    const { completed, code, tokens } = host.answers[index]
    rows.push({ id: sample.task_id, arm, tokens, delivered: Boolean(completed && verifyDocs(cwd, sample, code)) })
  }
}
save(process.argv[2], { rows, input: inputHash, protocols: Object.values(hosts).map(host => host.protocol) })
for (const arm of Object.keys(hosts)) console.log(arm, rows.filter(row => row.arm === arm && row.delivered).length)
