import { parser } from '@lezer/python'
import { compileScalar, probes } from './semantic.mjs'

export function scalarTarget(source, goal) {
  if (!source || source.length > 16000) return
  const statements = goal.split(/\r?\n/).map(line => line.trim()).filter(line => /^assert\b/.test(line))
  if (statements.length < 3 || statements.length > 8) return
  const tree = parser.parse(source)
  let invalid = false
  tree.iterate({ enter(node) { if (node.type.isError) invalid = true } })
  if (invalid) return
  const targets = []
  for (const node of tree.topNode.getChildren('FunctionDefinition')) {
    const before = source.slice(node.from, node.to).trimEnd()
    const original = compileScalar(before)
    if (!original || !statements.every(line => line.startsWith('assert ' + original.name + '('))) continue
    const rows = probes({ content: statements.join('\n') }, original, true)
    const match = /^(def [^\n]+:\n +return )([^\n#]+)$/.exec(before)
    if (!match || !rows || rows.length !== statements.length || rows.every(row => row.before === row.expected) ||
        new Set(rows.map(row => row.expected)).size < 2) return
    const params = original.signature.split('(')[1].split(')')[0].split(/,\s*/)
    targets.push({ before, prefix: match[1], params, rows })
  }
  if (targets.length === 1) return targets[0]
}

export function synthesize(target, signal) {
  const { params, rows, prefix } = target
  const levels = Array.from({ length: 8 }, () => [])
  const seen = new Set()
  const stats = { considered: 0, distinct: 0 }
  let solution
  const full = () => solution || stats.considered >= 32000 || seen.size >= 4096
  function offer(size, code, values) {
    stats.considered++
    if (!values.every(value => Number.isSafeInteger(value) ||
        typeof value === 'string' && value.length <= 256)) return
    const key = JSON.stringify(values)
    if (seen.has(key)) return
    seen.add(key)
    stats.distinct++
    levels[size].push({ code, values })
    if (!rows.every(({ expected }, index) => values[index] === expected)) return
    const after = prefix + code
    const compiled = compileScalar(after)
    if (compiled && rows.every(({ args, expected }) => compiled.evaluate(args) === expected)) solution = after
  }
  signal?.throwIfAborted()
  for (const [index, name] of params.entries()) offer(1, name, rows.map(row => row.args[index]))
  const constants = new Set(Array.from({ length: 11 }, (_, index) => index))
  for (const match of target.before.matchAll(/\b\d+\b/g)) constants.add(Number(match[0]))
  for (const value of constants) offer(1, String(value), rows.map(() => value))
  for (let size = 2; size < levels.length && !full(); size++) {
    signal?.throwIfAborted()
    for (const entry of levels[size - 1]) {
      if (full()) break
      if (size > 2 && entry.values.every(Number.isSafeInteger)) {
        for (const operator of ['+', '*']) {
          const code = '(' + entry.code + ' ' + operator + ' ' + entry.code + ')'
          if (code.length <= 512) offer(size, code, entry.values.map(value =>
            operator === '+' ? value + value : value * value))
          if (full()) break
        }
      }
      if (!entry.values.every(value => typeof value === 'string')) continue
      for (const [method, transform] of Object.entries({
        upper: value => value.toUpperCase(), lower: value => value.toLowerCase(),
        strip: value => value.trim(), lstrip: value => value.trimStart(), rstrip: value => value.trimEnd(),
      })) {
        offer(size, entry.code + '.' + method + '()', entry.values.map(transform))
        if (full()) break
      }
    }
    for (let width = 1; width < size - 1 && !full(); width++) {
      for (const left of levels[width]) {
        if (full()) break
        for (const right of levels[size - width - 1]) {
          if (full()) break
          const type = typeof left.values[0]
          if (!left.values.every((value, index) => typeof value === type && typeof right.values[index] === type)) continue
          for (const operator of type === 'string' ? ['+'] : ['+', '-', '*']) {
            const values = left.values.map((value, index) => operator === '+' ? value + right.values[index] :
              operator === '-' ? value - right.values[index] : value * right.values[index])
            offer(size, '(' + left.code + ' ' + operator + ' ' + right.code + ')', values)
            if (full()) break
          }
        }
      }
    }
  }
  return { after: solution, ...stats }
}
