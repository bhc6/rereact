import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { digest } from '../native/policy.mjs'
import { outcome, suiteCommand } from '../native/failures.mjs'

const [runtime, weights, python, out] = process.argv.slice(2, 6).map(item => resolve(item))
const joint = process.argv[6] === '--joint'
const transfer = process.argv[6] === '--transfer'
const pipeline = process.argv[6] === '--pipeline'
const audit = process.argv.includes('--audit')
const root = mkdtempSync(join(tmpdir(), 'rr-multi-'))
mkdirSync(out)
const files = {
  'billing.py': 'def total_price(price, quantity):\n    return price + quantity\n',
  'inventory.py': 'def remaining(stock, sold):\n    return stock + sold\n',
  'test_store.py': [
    'from billing import total_price', 'from inventory import remaining',
    'def test_price():', '    assert total_price(8, 3) == 24',
    'def test_stock():', '    assert remaining(10, 4) == 6',
    'def test_empty():', '    assert remaining(0, 0) == 0', '',
  ].join('\n'),
}
if (joint) {
  delete files['inventory.py']
  files['budget.py'] = 'def remaining(budget, cost):\n    return budget + cost\n'
  files['test_store.py'] = [
    'from billing import total_price', 'from budget import remaining',
    'def test_checkout():', '    assert remaining(100, total_price(8, 3)) == 76',
    'def test_empty():', '    assert remaining(0, total_price(0, 0)) == 0', '',
  ].join('\n')
}
if (transfer) {
  delete files['billing.py']
  delete files['inventory.py']
  files['labels.py'] = [
    'def clean_edges(text):', '    return text.lstrip()', '',
    'def normalize_case(text):', '    return text.upper()', '',
  ].join('\n')
  files['test_store.py'] = [
    'from labels import clean_edges, normalize_case', 'def test_display():',
    '    assert normalize_case(', '        clean_edges("  PiNe Tree  ")', '    ) == "pine tree"',
    'def test_blank():', '    assert normalize_case(clean_edges("")) == ""', '',
  ].join('\n')
}
if (pipeline) {
  delete files['billing.py']
  delete files['inventory.py']
  files['schedule.py'] = [
    'def seconds(minutes):', '    return minutes + 60', '',
    'def finish(start, duration):', '    return start - duration', '',
  ].join('\n')
  files['test_store.py'] = [
    'from schedule import finish, seconds', 'def test_arrival():',
    '    assert finish(17, seconds(4)) == 257',
    'def test_start():', '    assert finish(9, 0) == 9', '',
  ].join('\n')
}
const goal = pipeline ? 'Fix all failing tests in this repository. Edit the implementation and run pytest.\n\n' +
  'Convert minutes to seconds, then add the duration to the start time. Preserve these examples.\n' +
  'assert finish(100, 15) == 115\nassert seconds(3) == 180'
  : transfer ? 'Correct all failing tests in this project. Modify the implementation and run pytest. ' +
  'Edge cleaning removes whitespace at both ends. Case normalization converts letters to lowercase. Keep tests intact.'
  : 'Repair this project. Edit the implementation and run pytest.\n\nFix all failing tests. ' +
  'The total price is the unit price times the quantity. ' +
  (joint ? 'Remaining budget is the budget minus the cost.' : 'Remaining stock is reduced by the number sold.') + ' Keep tests intact.'
const report = {}
const order = pipeline ? ['rereact', 'native', 'unchecked'] : joint ? ['unchecked', 'rereact', 'native'] : ['native', 'unchecked', 'rereact']
for (const arm of audit ? order : ['rereact', 'native']) {
  const cwd = join(root, arm)
  mkdirSync(cwd)
  for (const [file, content] of Object.entries(files)) writeFileSync(join(cwd, file), content)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|comspec|userprofile|home|appdata|localappdata|programfiles|programdata|systemdrive|psmodulepath)$/i.test(key)))
  const path = Object.keys(env).find(key => key.toLowerCase() === 'path')
  env[path] = dirname(python) + ';' + env[path]
  Object.assign(env, { REREACT_HOME: join(root, arm + '-state'), DSH_TELEMETRY_DISABLED: '1', PYTHONDONTWRITEBYTECODE: '1' })
  const options = { cwd, env, windowsHide: true, encoding: 'utf8', timeout: 90000, maxBuffer: 4 * 1024 * 1024 }
  const initial = spawnSync(python, suiteCommand.split(' ').slice(1), options)
  const before = outcome(initial.stdout.replaceAll('\r\n', '\n'))
  assert.equal(before?.failed.size, joint || transfer || pipeline ? 1 : 2, initial.stdout)
  assert.equal(before.passed.size, 1)
  const mode = arm === 'rereact' ? ['--model', 'rereact', '--repository-repair'] : ['--strategy', 'native']
  const trace = join(out, arm + '.trace.json')
  const args = audit ? [resolve('examples/semantic_host.mjs'), runtime, weights, arm, trace, goal]
    : [resolve('native/cli.mjs'), '--agent', '--json', '--gguf', weights, '--runtime', runtime, ...mode, goal]
  const trial = spawnSync(process.execPath, args, { ...options, timeout: audit ? 125000 : options.timeout })
  writeFileSync(join(out, arm + '.jsonl'), trial.stdout)
  if (trial.error) throw trial.error
  if (!trial.stdout.includes('"session"')) throw Error(trial.stderr.slice(-600))
  const log = trial.stdout.trim().split('\n').filter(line => line.startsWith('{')).map(JSON.parse)
  report[arm] = { status: trial.status, transcript: digest(trial.stdout),
    reason: log.findLast(item => item.type === 'final')?.reason?.kind,
    ...(audit && { trace: JSON.parse(readFileSync(trace)) }),
    tools: log.filter(item => item.type === 'tool_call').map(item => item.tool),
    testsIntact: readFileSync(join(cwd, 'test_store.py'), 'utf8') === files['test_store.py'] }
  console.log(arm, trial.status, report[arm].trace?.inferences, report[arm].trace?.candidates)
}
if (audit) {
  for (const field of ['runtime', 'weights', 'goal'])
    assert.equal(new Set(Object.values(report).map(item => item.trace[field])).size, 1)
}
for (const arm of Object.keys(report)) {
  const cwd = join(root, arm)
  const check = spawnSync(python, ['-m', 'pytest', '-q'], { cwd, timeout: 30000 })
  const module = joint ? 'budget' : 'inventory'
  const extra = spawnSync(python, ['-c', pipeline ? 'from schedule import finish, seconds\n' +
    'assert all(seconds(m) == 60*m and finish(t,m) == t+m for m in (0, 2, 7, 19) for t in (0, 11, 88))'
    : transfer ? 'from labels import clean_edges, normalize_case\n' +
    'values = [" A b ", "  ", "\\tOak\\n", "X", " X", "Y  ", "17", "rEd  bLue", "ÄÖÜ"]\n' +
    'assert all(clean_edges(v) == v.strip() and normalize_case(v) == v.lower() for v in values)'
    : 'from billing import total_price\nfrom ' + module + ' import remaining\n' +
    'assert all(total_price(price, count) == price*count for price in (0, 3, 11) for count in (1, 2, 9))\n' +
    'assert all(remaining(stock, sold) == stock-sold for stock in (5, 9, 27) for sold in (0, 1, 5))'], { cwd, timeout: 30000 })
  Object.assign(report[arm], { publicExit: check.status, extraExit: extra.status })
  if (joint) {
    const replay = {}
    for (const subset of [[], ['billing.py'], ['budget.py'], ['billing.py', 'budget.py']]) {
      const copy = mkdtempSync(join(root, 'replay-'))
      for (const [file, original] of Object.entries(files))
        writeFileSync(join(copy, file), subset.includes(file) ? readFileSync(join(cwd, file)) : original)
      const result = spawnSync(python, suiteCommand.split(' ').slice(1), { cwd: copy, encoding: 'utf8', timeout: 30000 })
      const observed = outcome(result.stdout.replaceAll('\r\n', '\n'))
      assert.ok(observed && observed.failed.size + observed.passed.size === 2, result.stdout)
      replay[subset.join('+') || 'baseline'] = [...observed.failed]
    }
    report[arm].replay = replay
  }
}
writeFileSync(join(out, 'summary.json'), JSON.stringify(report, null, 2) + '\n')
console.table(Object.entries(report).map(([arm, item]) => ({ arm, testsIntact: item.testsIntact, publicExit: item.publicExit, extraExit: item.extraExit })))
