import { cases } from './loop_cases.mjs'

const fresh = [
  { name: 'nonempty', goal: 'Keep the nonempty strings, in order, preserving whitespace.',
    source: 'function nonempty(values) {\n  return values.map(value => value.trim())\n}\n',
    visible: [[[['a', '', 'b']], ['a', 'b']], [[[' ', '']], [' ']], [[[]], []]] },
  { name: 'wrapIndex', goal: 'Return the nonnegative remainder of an integer index modulo a positive size.',
    source: 'function wrapIndex(index, size) {\n  return index % size\n}\n',
    visible: [[[-1, 5], 4], [[7, 3], 1], [[-6, 3], 0]] },
  { name: 'firstKey', goal: 'Return the first own enumerable key with the target value, or null if absent. Use strict equality.',
    source: 'function firstKey(record, target) {\n  return Object.keys(record)[0]\n}\n',
    visible: [[[{ a: 3, b: 5 }, 5], 'b'], [[{}, 0], null], [[{ x: '3' }, 3], null]] },
  { name: 'dedupeRuns', goal: 'Collapse each consecutive run of equal numbers into a single number. Preserve order.',
    source: 'function dedupeRuns(items) {\n  return Array.from(new Set(items))\n}\n',
    visible: [[[[1, 1, 2, 1]], [1, 2, 1]], [[[]], []], [[[2, 2]], [2]]] },
]
export const tasks = [...cases, ...fresh].map((task, index) => ({ ...task,
  split: index < cases.length ? 'retest' : 'new-development', signature: task.source.split('\n')[0],
  contract: 'JavaScript. ' + task.goal + '\n' + task.visible.map(([args, value]) =>
    task.name + '(' + args.map(arg => JSON.stringify(arg)).join(', ') + ') should return ' + JSON.stringify(value)).join('\n'),
}))
