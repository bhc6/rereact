import { observeExamples } from '../native/example-check.mjs'

export const cases = [
  { name: 'canShip', file: 'src/orders.js', locate: false,
    goal: 'Return true exactly when stock covers a strictly positive requested quantity.',
    source: 'function canShip(stock, quantity) {\n  return stock > quantity\n}\n',
    visible: [[[3, 3], true], [[4, 0], false], [[1, 4], false]] },
  { name: 'tailPair', file: 'src/sequence.js', locate: false,
    goal: 'Return the last two items of the array in their original order, or all items if shorter.',
    source: 'function tailPair(items) {\n  return items.slice(0, 2)\n}\n',
    visible: [[[[2, 5, 7]], [5, 7]], [[[8]], [8]], [[[]], []]] },
  { name: 'joinPath', file: 'src/routes.js', locate: true,
    goal: 'Join the two nonempty path components with one slash. Remove any trailing slashes on the left and leading slashes on the right.',
    source: "function joinPath(left, right) {\n  return left + '/' + right\n}\n",
    visible: [[['a/', '/b'], 'a/b'], [['foo', 'bar'], 'foo/bar'], [['ab///', 'x'], 'ab/x']] },
  { name: 'getCount', file: 'src/counters.js', locate: true,
    goal: 'Return the count property if present. Fall back to 1 when the count is null or undefined. Preserve zero.',
    source: 'function getCount(record) {\n  return record.count || 1\n}\n',
    visible: [[[{ count: 0 }], 0], [[{}], 1], [[{ count: 7 }], 7]] },
]

export function prompt(task) {
  return 'Fix ' + task.name + ' in this JavaScript project. ' +
    (task.locate ? 'Search under src/ for the function and read its file.' : 'Read ' + task.file + '.') +
    ' Use edit to correct the implementation. Keep the function signature. Report what changed.\n' +
    task.goal + '\n' + task.visible.map(([args, value]) => task.name + '(' +
      args.map(arg => JSON.stringify(arg)).join(', ') + ') should return ' + JSON.stringify(value)).join('\n')
}

export async function assess(task, code, examples, signal, onIssue, retryErrors = false) {
  let category
  const rows = await observeExamples(task.name, code, examples.map(([args, value]) => ({ args, value })), signal,
    (retryErrors || onIssue) ? issue => { category = issue; onIssue?.(issue) } : undefined)
  if (!rows && retryErrors && ['SyntaxError', 'ReferenceError', 'TypeError'].includes(category))
    return { status: 'fail', feedback: 'The proposed code raised ' + category + ' during the visible check.' }
  if (!rows) return { status: 'unknown' }
  const checks = rows.map(({ actual, passed }, index) => ({
    status: passed ? 'pass' : 'fail',
    feedback: JSON.stringify({ args: examples[index][0], expected: examples[index][1], actual }),
  }))
  const failure = checks.find(item => item.status === 'fail')
  return failure ? { ...failure, checks } : { status: 'pass' }
}
