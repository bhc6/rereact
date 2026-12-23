import { parseExpressionAt } from 'acorn'
import { functionScope } from './function-scope.mjs'
import { digest } from './policy.mjs'

function literal(node) {
  if (node.type === 'Literal' && (node.value === null || ['boolean', 'string'].includes(typeof node.value) ||
      Number.isFinite(node.value))) return node.value
  if (node.type === 'Identifier' && ['True', 'False', 'None'].includes(node.name))
    return node.name === 'None' ? null : node.name === 'True'
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument.type === 'Literal' &&
      Number.isFinite(node.argument.value)) return -node.argument.value
  if (node.type === 'ArrayExpression') return node.elements.map(literal)
  if (node.type === 'ObjectExpression') return Object.fromEntries(node.properties.map(property => {
    if (property.type !== 'Property' || property.computed || property.kind !== 'init' ||
        typeof property.key.value !== 'string' || property.key.value === '__proto__') throw Error()
    return [property.key.value, literal(property.value)]
  }))
  throw Error()
}

function read(text) {
  const expression = text.trim()
  const wrapped = expression.startsWith('(') && expression.endsWith(')') && expression.includes(',')
    ? '[' + expression.slice(1, -1) + ']' : expression
  const node = parseExpressionAt(wrapped, 0, { ecmaVersion: 'latest' })
  if (wrapped.slice(node.end).trim()) throw Error()
  return literal(node)
}

export function contractExamples(source) {
  const scope = functionScope(source)
  if (!scope) return
  const prefix = source.slice(0, scope.start).trimEnd()
  const start = prefix.lastIndexOf('/*')
  if (start < 0 || prefix.indexOf('*/', start) !== prefix.length - 2) return
  const raw = prefix.slice(start + 2, -2).split('\n')
  const lines = raw.map(line => line.trim().replace(/^\*\s*/, ''))
  const parameters = /\(([^()]*)\)/.exec(scope.signature)?.[1]?.split(',').map(name => name.trim())
  const examples = new Map()
  for (const [index, line] of lines.entries()) {
    let end = index
    let args, expected
    try {
      const call = /^(?:(?:>>>|assert|for|example:)\s*)?([\w$]+)\((.*?)\)\s*(?:#\s*)?(?:(?:==?>|===?|=|->|➞|→|(?:should )?returns?)\s*(.+))?$/i.exec(line)
      if (call && call[1] === scope.name) {
        args = read('[' + call[2] + ']')
        expected = call[3]
        if (!expected && line.startsWith('>>>')) expected = lines[++end]
      } else if (parameters && /^input\s*:/i.test(line)) {
        const input = line.replace(/^input\s*:\s*/i, '')
        const entries = [...input.matchAll(/(?:^|,\s*)([\w$]+)\s*=\s*/g)]
        if (entries.length !== parameters.length || entries.some((entry, pos) => entry[1] !== parameters[pos])) continue
        args = entries.map((entry, pos) => read(input.slice(entry.index + entry[0].length, entries[pos + 1]?.index)))
        expected = /^output\s*:\s*(.+)$/i.exec(lines[++end])?.[1]
      }
      if (!expected) continue
      const value = read(expected.replace(/\s+#.*$/, '').replace(/\.$/, ''))
      const key = JSON.stringify(args)
      const previous = examples.get(key)
      if (previous && JSON.stringify(previous.value) !== JSON.stringify(value)) return
      const reference = { line: prefix.slice(0, start).split('\n').length + index, text: raw.slice(index, end + 1).join('\n') }
      if (previous) previous.references.push(reference)
      else examples.set(key, { args, value, references: [reference] })
    } catch {}
  }
  if (examples.size && examples.size <= 16)
    return { name: scope.name, source: digest(source), examples: [...examples.values()] }
}
