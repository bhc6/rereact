import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const [model, envFile] = process.argv.slice(2)
if (!model || !envFile) throw Error('Pass a model and trusted env file. Uses real tokens.')
const home = mkdtempSync(join(tmpdir(), 'rereact-compare-'))
const cli = fileURLToPath(new URL('../native/cli.mjs', import.meta.url))
const cases = [
  {
    name: 'price', args: 'cents, percent', bug: 'Math.round(cents * percent / 100)',
    rule: 'Return the price after applying the percent discount. Round to nearest integer cent.',
    examples: [[100, 10, 90], [55, 0, 55], [82, 100, 0], [101, 50, 51]],
    extra: [[199, 30, 139], [17, 90, 2], [15, 70, 5]],
  },
  {
    name: 'pages', args: 'items, size', bug: 'Math.floor(items / size)',
    rule: 'Return how many pages hold the items, including a partial last page. Empty results still have one page.',
    examples: [[11, 10, 2], [0, 1, 1], [22, 11, 2], [1, 5, 1]],
    extra: [[81, 8, 11], [0, 7, 1], [77, 7, 11]],
  },
]

function verification(examples) {
  return "const assert = require('node:assert/strict')\nconst calculate = require('./subject.cjs')\n"
    + examples.map(([left, right, expected]) =>
      'assert.equal(calculate(' + left + ', ' + right + '), ' + expected + ')').join('\n') + '\n'
}

for (const [index, item] of cases.entries()) {
  const cwd = join(home, item.name)
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'subject.cjs'), 'module.exports = (' + item.args + ') => ' + item.bug + '\n')
  writeFileSync(join(cwd, 'rules.txt'), item.rule + '\n')
  writeFileSync(join(cwd, 'check.cjs'), verification(item.examples))
  execFileSync('git', ['init', '--quiet'], { cwd })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd })
  for (const single of index ? [false, true] : [true, false]) {
    const start = performance.now()
    const response = spawnSync(process.execPath, [
      cli, '--env', resolve(envFile), '--model', model, '--cwd', cwd, '--calls', '12', '--json',
      '--edit', 'subject.cjs', '--check', 'node check.cjs', ...(single ? ['--single'] : []),
      'Fix subject.cjs according to rules.txt. Read both files. If rereact_investigate is available, '
        + 'use it once to read rules.txt while you inspect subject.cjs. The harness runs the checks.',
    ], { encoding: 'utf8', env: { ...process.env, REREACT_HOME: home }, timeout: 180000, windowsHide: true })
    const seconds = (performance.now() - start) / 1000
    const id = /ReReAct run ([a-f0-9-]+)/.exec(response.stderr)?.[1]
    if (!id) throw Error(response.stderr)
    const run = join(home, id)
    const state = JSON.parse(readFileSync(join(run, 'report.json'), 'utf8'))
    const result = { name: item.name, single, seconds, calls: state.calls, tokens: state.tokens,
      peak: state.peak, deliveries: state.deliveries, candidate: response.status === 0 }
    if (result.candidate) {
      const independent = join(home, 'holdout-' + id)
      mkdirSync(independent)
      writeFileSync(join(independent, 'subject.cjs'), readFileSync(join(cwd, 'subject.cjs')))
      writeFileSync(join(independent, 'check.cjs'), verification(item.extra))
      execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', join(run, 'changes.patch')], { cwd: independent })
      const holdout = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + independent, 'check.cjs'], {
        cwd: independent, env: { SystemRoot: process.env.SystemRoot }, timeout: 5000, windowsHide: true,
      })
      result.holdout = holdout.status === 0
      if (holdout.status !== 0) console.error('Independent check failed for', item.name, id)
    }
    console.log(JSON.stringify(result))
  }
}
