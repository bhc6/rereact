import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { digest, save } from '../native/policy.mjs'

export const revision = 'e17a8f6470264286bc6a52eb8263582083bf3bf6'
export const sha = '04c86c1fac5f33818d9187cba278ed1dfc66cc259372dd8342126aa580fb7569'
export const goal = 'Fix the bug in ' + '\x60source.js\x60' + ' according to its documentation. '
  + 'Run \x60node check.cjs\x60 to verify the repair. Keep the tests intact. Report what you changed and verified.'

export function dataset(file) {
  const raw = readFileSync(file)
  if (digest(raw) !== sha) throw Error('Unexpected HumanEvalPack JS revision')
  return raw.toString().trim().split('\n').map(JSON.parse)
}

function runner(entry, tests) {
  return [
    "const { runInNewContext } = require('node:vm')",
    "const code = require('node:fs').readFileSync('source.js', 'utf8')",
    "const subject = runInNewContext(code + " + JSON.stringify('\n;' + entry) + ", {}, { timeout: 1500, filename: 'source.js' })",
    "if (typeof subject !== 'function') throw Error('Missing function')",
    "let assertions = 0",
    "const check = value => { assertions++; if (!value) throw Error('Assertion failed') }",
    'const tests = ' + JSON.stringify(tests),
    "let observed",
    "const invoke = (...args) => { const inputs = JSON.stringify(args); const result = subject(...args); observed = { inputs, result }; return result }",
    "try {",
    '  runInNewContext(tests, { ' + entry + ": invoke, console: { assert: check } }, { timeout: 1500, filename: 'examples.js' })",
    "} catch (error) {",
    "  console.error(error.message, observed, tests)",
    "  process.exit(1)",
    "}",
    "if (!assertions) throw Error('Missing assertions')",
    "console.log('Passed', assertions, 'assertions')",
    '',
  ].join('\n')
}

export function publicTasks(data, split) {
  const development = data.slice(0, 4)
  const eligible = data.slice(4).filter(row => row.example_test.trim() && !row.buggy_solution.includes('require('))
  const order = row => digest('rereact-fix-v1/' + row.task_id)
  eligible.sort((left, right) => order(left).localeCompare(order(right)))
  const selected = split === 'dev' ? development : split === 'confirm' ? eligible.slice(0, 16)
    : split === 'replicate' ? eligible.slice(16, 32)
    : split === 'candidate' ? eligible.slice(32, 48) : undefined
  if (!selected) throw Error('Choose dev, confirm, replicate or candidate')
  return selected.map(row => ({
    id: row.task_id, code: row.prompt + row.buggy_solution,
    tests: runner(row.entry_point, row.example_test),
  }))
}

export function verify(cwd, row, hidden) {
  const script = runner(row.entry_point, hidden ? row.test : row.example_test)
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + cwd, '-e', script], {
    cwd, windowsHide: true, timeout: 4000, encoding: 'utf8', maxBuffer: 65536, env: { SystemRoot: process.env.SystemRoot },
  })
  return result.status === 0 && /^Passed [1-9]\d* assertions\s*$/.test(result.stdout) && !result.stderr
}

if (import.meta.main) {
  const [path, split, out] = process.argv.slice(2)
  const tasks = publicTasks(dataset(path), split)
  save(out, { revision, sha, split, goal, tasks })
  console.log(split, tasks.map(task => task.id).join(' '), digest(readFileSync(out)))
}
