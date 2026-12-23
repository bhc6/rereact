import { observeExamples } from './example-check.mjs'
import { digest } from './policy.mjs'

const json = JSON.stringify
const kind = value => Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value

function variants(value) {
  if (Number.isSafeInteger(value)) return [0, 1, -1, -value, value - 1, value + 1].filter(Number.isSafeInteger)
  if (typeof value === 'boolean') return [!value]
  const string = typeof value === 'string'
  if ((!string && !Array.isArray(value)) || !value.length || value.length > 128) return []
  const items = [...value]
  const changed = [items.slice(0, 1), [...items].reverse(), [...items, items.at(-1)],
    items.slice(1), items.map(() => items[0]), []]
  return string ? changed.map(parts => parts.join('')) : changed
}

function unseen(examples) {
  const known = new Set(examples.map(({ args }) => json(args)))
  const streams = examples.flatMap(({ args }) => args.map((value, position) =>
    variants(value).map(next => args.with(position, next))))
  const probes = []
  for (let round = 0; round < 6; round++) {
    for (const stream of streams) {
      const args = stream[round]
      if (!args) continue
      const key = json(args)
      if (known.has(key) || key.length > 2048) continue
      known.add(key)
      probes.push({ args })
      if (probes.length === 12) return probes
    }
  }
  return probes
}

function properties(examples) {
  const result = []
  if (new Set(examples.map(item => json(item.args))).size < 3) return result
  const output = kind(examples[0].value)
  if (examples.every(item => kind(item.value) === output))
    result.push(['type', (_, value) => kind(value) === output])
  if (!examples.every(({ args }) => args.length === 1 && Array.isArray(args[0]))) return result
  const lengths = new Set(examples.map(({ args }) => args[0].length))
  if (lengths.size > 1 && examples.every(({ args, value }) => Array.isArray(value) && args[0].length === value.length))
    result.push(['length', ([items], value) => Array.isArray(value) && value.length === items.length])
  if (new Set(examples.map(item => json(item.value))).size >= 3 &&
      examples.every(({ args, value }) => args[0].some(item => json(item) === json(value))))
    result.push(['member', ([items], value) => !items.length || items.some(item => json(item) === json(value))])
  return result
}

export async function auditCandidates({ name, examples, candidates, oracle }, signal) {
  signal.throwIfAborted()
  if (!Array.isArray(examples) || !examples.length || examples.length > 16 ||
      examples.some(item => !Array.isArray(item?.args) || item.args.length > 16 || json(item).length > 8192) ||
      !Array.isArray(candidates) || !candidates.length || candidates.length > 8 ||
      candidates.some(code => typeof code !== 'string' || !code || code.length > 9000) ||
      oracle !== undefined && typeof oracle !== 'function') throw Error('Invalid candidate audit')
  const probes = unseen(examples)
  const rules = properties(examples)
  const entries = []
  const eligible = []
  for (const code of new Set(candidates)) {
    const publicResults = await observeExamples(name, code, examples, signal)
    signal.throwIfAborted()
    const entry = { hash: digest(code), status: !publicResults ? 'unknown' :
      publicResults.every(item => item.passed) ? 'eligible' : 'failed' }
    entries.push(entry)
    if (entry.status !== 'eligible') continue
    const observed = probes.length && await observeExamples(name, code, probes, signal)
    signal.throwIfAborted()
    if (!observed) {
      entry.status = probes.length ? 'unknown' : 'unsupported'
      continue
    }
    entry.observations = observed.map(({ actual }) => digest(json(actual)))
    entry.conflicts = rules.filter(([, check]) =>
      observed.some(({ actual }, index) => !check(probes[index].args, actual))).map(([rule]) => rule)
    eligible.push({ entry, observed })
  }
  const differing = probes.flatMap((probe, index) =>
    new Set(eligible.map(({ entry }) => entry.observations[index])).size > 1 ? [index] : [])
  const trace = { entries, support: digest(json(examples)), inputs: probes.map(item => digest(json(item.args))),
    properties: rules.map(([rule]) => rule), differing }
  if (oracle && eligible.length) {
    const order = [...differing, ...probes.map((_, index) => index).filter(index => !differing.includes(index))]
    const expected = await oracle({ name, inputs: order.map(index => structuredClone(probes[index].args)) }, signal)
    signal.throwIfAborted()
    if (expected != null) {
      if (typeof expected.source !== 'string' || !expected.source.trim() || !Array.isArray(expected.values) ||
          expected.values.length !== probes.length || order.some((_, index) => json(expected.values[index]) === undefined))
        throw Error('Expected sourced probe results')
      trace.host = { source: digest(expected.source), expected: digest(json(expected.values)) }
      for (const { entry, observed } of eligible) entry.status = order.every((index, position) =>
        json(observed[index].actual) === json(expected.values[position])) ? 'matched' : 'rejected'
    }
  }
  return trace
}
