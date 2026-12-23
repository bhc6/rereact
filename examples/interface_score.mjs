import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileScalar } from '../native/semantic.mjs'
import { digest, save } from '../native/policy.mjs'
import { inputs, rules } from './diagnostic_tasks.mjs'
import { hash, lines } from './fix_docs.mjs'

function field(text) {
  try {
    const value = JSON.parse(text)
    if (value && Object.keys(value).length === 1 && typeof value.expression === 'string') return value.expression
  } catch {}
}

export function extract(choice, format) {
  const { content, tool_calls: calls = [] } = choice.message
  const text = content?.trim() ?? ''
  const fn = calls.length === 1 && calls[0].function
  const tool = format === 'tool'
  const argument = tool ? fn?.name === 'submit' && field(fn.arguments) : format === 'json' ? field(text) : text
  const valid = Boolean(argument && (tool ? choice.finish_reason === 'tool_calls' :
    choice.finish_reason === 'stop' && !calls.length && (format === 'json' || !/[\n\x60]/.test(argument))))
  const raw = argument || (!calls.length && text) || ''
  const fenced = raw.match(/^\x60{3}(?:json|python|py)?\s*\n([\s\S]+)\n\x60{3}$/)?.[1]
  const value = (field(fenced ?? raw) ?? fenced ?? raw).trim()
  const returns = [...value.matchAll(/(?:^|\n|\x60)\s*return[ \t]+([^\x60\r\n]+)/g)]
  const expression = returns.length === 1 ? returns[0][1].trim() : returns.length ? '' : value
  return { valid, expression, strict: valid && argument.trim() === expression }
}

export function evaluate(index, expression) {
  if (!expression || /[\n\r]/.test(expression)) return 'unsupported'
  const compiled = compileScalar('def probe(x):\n    return ' + expression)
  const probes = index < 6 ? [-13, 1, 19] : ['   tY', 'z Q  ', ' AbC ', '']
  const values = probes.map(arg => compiled?.evaluate([arg]))
  if (values.includes(undefined)) return 'unsupported'
  return probes.every((arg, i) => values[i] === rules[index](arg)) ? 'pass' : 'wrong'
}

function report(directory) {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const seal = json('seal.json')
  for (const name of ['protocol.json', 'events.jsonl', 'memory.json']) assert.equal(hash(file(name)), seal[name])
  const protocol = json('protocol.json')
  assert.equal(protocol.tasks, digest(JSON.stringify(inputs)))
  assert.equal(protocol.fixture, hash('examples/diagnostic_tasks.mjs'))
  assert.equal(protocol.sources['semantic.mjs'], hash('native/semantic.mjs'))
  const rows = lines(file('events.jsonl'))
  const remaining = new Set(inputs.flatMap((_, index) => Object.keys(protocol.arms).map(arm => index + '-' + arm)))
  const summary = {}, details = []
  for (const { index, arm, response, ms } of rows) {
    assert(remaining.delete(index + '-' + arm))
    const choice = response.choices[0]
    const result = extract(choice, protocol.arms[arm].format)
    const status = evaluate(index, result.expression)
    details.push({ index, arm, ...result, status })
    const total = summary[arm] ??= { valid: 0, strictPass: 0, recoveredPass: 0, unsupported: 0,
      wrong: 0, copied: 0, truncated: 0, tokens: 0, ms: 0 }
    total.valid += Number(result.valid)
    total.strictPass += Number(result.strict && status === 'pass')
    total.recoveredPass += Number(status === 'pass')
    total.unsupported += Number(status === 'unsupported')
    total.wrong += Number(status === 'wrong')
    total.copied += Number(result.expression === inputs[index].source.split('return ')[1])
    total.truncated += Number(choice.finish_reason === 'length')
    total.tokens += response.usage.total_tokens
    total.ms += ms
  }
  assert.equal(remaining.size, 0)
  save(file('report.json'), { seal, scorer: hash(new URL(import.meta.url)), summary, details })
  console.table(summary)
}
if (import.meta.main) report(process.argv[2])
