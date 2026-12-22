import { parser } from '@lezer/python'

const scalar = value => Number.isSafeInteger(value) ||
  typeof value === 'string' && value.length <= 256 && /^[\t\n\r -~]*$/.test(value)

function children(node) {
  const result = []
  for (let item = node.firstChild; item; item = item.nextSibling) result.push(item)
  return result
}

function supported(value) {
  if (!scalar(value)) throw Error('Unsupported value')
  return value
}

function expression(node, text, values, depth = 0) {
  if (depth > 24) throw Error('Expression too deep')
  const evaluate = child => expression(child, text, values, depth + 1)
  const token = child => text.slice(child.from, child.to)
  const parts = children(node)
  const raw = token(node)
  if (node.name === 'VariableName') return supported(values.get(raw))
  if (node.name === 'Number' && /^(?:0|[1-9]\d*)$/.test(raw)) return supported(Number(raw))
  if (node.name === 'String' && /^(?:"[^"\\]*"|'[^'\\]*')$/.test(raw)) return supported(raw.slice(1, -1))
  if (node.name === 'ParenthesizedExpression' && parts.length === 3) return evaluate(parts[1])
  if (node.name === 'UnaryExpression' && token(parts[0]) === '-') {
    const operand = evaluate(parts[1])
    if (Number.isSafeInteger(operand)) return -operand
  }
  if (node.name === 'BinaryExpression' && parts.length === 3) {
    const left = evaluate(parts[0])
    const right = evaluate(parts[2])
    const op = token(parts[1])
    if (op === '+' && typeof left === typeof right) return supported(left + right)
    if (Number.isSafeInteger(left) && Number.isSafeInteger(right)) {
      if (op === '-') return supported(left - right)
      if (op === '*') return supported(left * right)
    }
  }
  if (node.name === 'CallExpression' && parts[0].name === 'MemberExpression' && token(parts[1]) === '()') {
    const [target, dot, property] = children(parts[0])
    if (dot.name === '.' && property?.name === 'PropertyName') {
      const value = evaluate(target)
      if (typeof value === 'string') {
        switch (token(property)) {
          case 'upper': return value.toUpperCase()
          case 'lower': return value.toLowerCase()
          case 'strip': return value.trim()
          case 'lstrip': return value.trimStart()
          case 'rstrip': return value.trimEnd()
        }
      }
    }
  }
  throw Error('Unsupported expression')
}

export function compileScalar(source) {
  if (!source || source.length > 6000 || !/^def [A-Za-z_]\w*\(/.test(source)) return
  const tree = parser.parse(source)
  let valid = true
  tree.iterate({ enter(node) { if (node.type.isError) valid = false } })
  const head = tree.topNode.firstChild
  if (!valid || head?.name !== 'FunctionDefinition' || head.nextSibling) return
  const body = head.getChild('Body')
  const signature = source.slice(0, body.from + 1)
  const match = /^def ([A-Za-z_]\w*)\(([A-Za-z_]\w*(?:,\s*[A-Za-z_]\w*)*)\):$/.exec(signature)
  if (!match) return
  const params = match[2].split(/,\s*/)
  const statements = children(body).slice(1).filter(item => item.name !== 'Comment')
  if (params.length > 6 || new Set(params).size !== params.length || statements.length > 12 ||
      statements.at(-1)?.name !== 'ReturnStatement') return
  return { name: match[1], signature, arity: params.length, evaluate(args) {
    if (args.length !== params.length || !args.every(scalar)) return
    const values = new Map(params.map((name, index) => [name, args[index]]))
    try {
      for (const statement of statements) {
        const parts = children(statement)
        if (statement.name === 'ReturnStatement' && statement.from === statements.at(-1).from && parts.length === 2)
          return expression(parts[1], source, values)
        if (statement.name !== 'AssignStatement' || parts.length !== 3 ||
            parts[0].name !== 'VariableName' || parts[1].name !== 'AssignOp') return
        values.set(source.slice(parts[0].from, parts[0].to), expression(parts[2], source, values))
      }
    } catch { return undefined }
  } }
}

function assertionRows(text, name) {
  const tree = parser.parse(text)
  let valid = true
  tree.iterate({ enter(node) { if (node.type.isError) valid = false } })
  if (!valid) return
  const rows = []
  for (const statement of children(tree.topNode)) {
    if (statement.name === 'Comment') continue
    if (statement.name !== 'AssertStatement' || children(statement).length !== 2) return
    const [call, op, expected] = children(statement.lastChild)
    if (call?.name !== 'CallExpression' || call.firstChild.name !== 'VariableName' ||
        text.slice(call.firstChild.from, call.firstChild.to) !== name || !op || text.slice(op.from, op.to) !== '==') return
    const args = children(call.lastChild).slice(1, -1).filter(item => item.name !== ',')
    const literal = node => {
      if (!['Number', 'String', 'UnaryExpression'].includes(node.name)) throw Error('Expected scalar')
      return expression(node, text, new Map())
    }
    rows.push([args.map(literal), literal(expected)])
  }
  return rows
}

export function probes(answer, original, explicit = false) {
  if (answer?.truncated || answer?.calls?.length || !answer?.content || answer.content.length > 3000) return
  const content = answer.content.trim().replace(/^\x60{3}(?:json|python|py)?\s*\n([\s\S]+)\n\x60{3}$/, '$1')
  let rows
  try { rows = content.startsWith('[') ? JSON.parse(content) : assertionRows(content, original.name) } catch { return }
  if (!Array.isArray(rows) || rows.length < (explicit ? 1 : 2) || rows.length > 8) return
  const seen = new Set()
  const results = []
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || !Array.isArray(row[0]) || !scalar(row[1])) return
    const [args, expected] = row
    if (args.length !== original.arity || !args.every(scalar) || seen.has(JSON.stringify(args))) return
    const before = original.evaluate(args)
    if (before === undefined) return
    seen.add(JSON.stringify(args))
    results.push({ args, expected, before })
  }
  if (!explicit && (new Set(results.map(item => item.expected)).size < 2 ||
      results.every(item => item.before === item.expected))) return
  return results
}

export async function independentChecks(goal, source, ask, record, generate = true) {
  const original = compileScalar(source)
  if (!original) return
  const assertions = goal.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('assert ' + original.name + '('))
  const supplied = assertions.length && probes({ content: assertions.join('\n') }, original, true)
  if (!generate && !supplied) return
  const answer = supplied || await ask([goal, original.signature,
    'Write three distinct Python unit tests for ' + original.name + ' alone. ' +
    'Use literal strings or integers as arguments and expected values. Include a boundary case. ' +
    'Return only three lines of the form assert ' + original.name + '(...) == expected. No implementation or explanation.'].join('\n\n'), 256)
  const cases = supplied || probes(answer, original)
  const explicit = Boolean(supplied)
  record?.({ kind: 'probes', explicit, accepted: Boolean(cases), count: cases?.length ?? 0 })
  if (!cases) return
  const check = candidate => {
    const compiled = compileScalar(candidate)
    const results = cases.map(item => compiled?.signature === original.signature ? compiled.evaluate(item.args) : undefined)
    const unknown = results.includes(undefined)
    const matched = results.filter((value, index) => value === cases[index].expected).length
    const accepted = matched === cases.length
    record?.({ kind: 'semantic', accepted, unknown, matched, count: cases.length })
    return accepted
  }
  check.explicit = explicit
  return check
}
