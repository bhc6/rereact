import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { compileScalar } from '../native/semantic.mjs'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import { weightHash } from './fix_docs.mjs'

const [runtime, weights, directory] = process.argv.slice(2)
const arms = ['blind', 'file', 'span', 'feedback']
import { names, rules, units, inputs } from './diagnostic_tasks.mjs'
const hash = file => digest(readFileSync(file))
const protocol = { split: 'diagnostic-only', arms, tasks: digest(JSON.stringify(inputs)), weights: hash(weights),
  runner: hash(new URL(import.meta.url)), runtime: hash('native/local.mjs'), attempts: 8 }
assert.equal(protocol.weights, weightHash)
mkdirSync(directory)
const save = (name, data) => writeFileSync(join(directory, name), JSON.stringify(data, null, 2), { flag: 'wx' })
save('protocol.json', protocol)
const engine = await localChat(runtime, weights)
const rows = []
try {
  for (const [index, task] of inputs.entries()) {
    for (const arm of arms) {
      const start = performance.now()
      const row = { arm, index, tokens: 0, calls: 0, candidates: [], selected: null, responses: [] }
      const ask = async (content, limit, sample = 0) => {
        let result
        await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content }],
          temperature: sample ? 0.8 : 0, seed: 101 + sample, max_tokens: limit },
        { writeHead() {}, end(data) { result = JSON.parse(data) } }, AbortSignal.timeout(30000), { external: true })
        row.tokens += result.usage.total_tokens
        row.calls++
        const text = result.choices[0].message.content?.trim() ?? ''
        row.responses.push(text)
        return text
      }
      const goal = 'Fix ' + task.name + ' in this Python project.\n' +
        task.examples.map(([arg, output]) => 'assert ' + task.name + '(' + JSON.stringify(arg) + ') == ' + JSON.stringify(output)).join('\n')
      const files = [...new Set(units.map(unit => unit.file))]
      const file = arm === 'blind' ? (await ask(goal + '\n' + files.map(path => path + '\n' +
        units.filter(unit => unit.file === path).map(unit => unit.source).join('\n')).join('\n') +
        '\nWhich file contains the function? Output the filename only.', 24)).match(/\bmodule\d\.py\b/)?.[0] : task.file
      row.fileHit = file === task.file
      const scope = units.filter(unit => unit.file === file)
      const name = ['blind', 'file'].includes(arm) ? (await ask(goal + '\n' + scope.map(unit => unit.source).join('\n') +
        '\nWhich function needs changing? Output its name only.', 20)).match(/\b(?:[a-z]+)\b/g)?.find(word =>
        scope.some(unit => unit.name === word)) : task.name
      row.spanHit = row.fileHit && name === task.name
      let failure = ''
      if (row.spanHit) for (let attempt = 0; attempt < protocol.attempts; attempt++) {
        const answer = await ask(goal + '\n' + task.source + failure +
          '\nGive just the corrected single return expression using x. No explanation.', 60, attempt)
        const lines = answer.split('\n').map(line => line.trim().replace(/^\x60+|\x60+$/g, ''))
        const expression = (lines.find(line => /^return\s+/.test(line)) ??
          lines.find(line => line && compileScalar('def trial(x):\n    return ' + line)?.evaluate([task.examples[0][0]]) !== undefined))
          ?.replace(/^return\s+/, '')
        if (!expression || row.candidates.includes(expression)) continue
        row.candidates.push(expression)
        if (arm === 'feedback') {
          const compiled = compileScalar('def ' + name + '(x):\n    return ' + expression)
          const failed = task.examples.find(([arg, expected]) => compiled?.evaluate([arg]) !== expected)
          if (!failed) { row.selected = row.candidates.length - 1; break }
          failure = '\nFailed candidate and example: ' + JSON.stringify({ expression, failed })
        }
      }
      if (row.candidates.length && arm !== 'feedback') {
        const choice = await ask(goal + '\n' + row.candidates.map((item, slot) => slot + ': ' + item).join('\n') +
          '\nChoose the best expression. Reply with its index only.', 10)
        row.selected = Number(choice.match(/\b\d+\b/)?.[0] ?? 0)
        if (!row.candidates[row.selected]) row.selected = 0
      }
      row.stop = !row.spanHit ? 'location' : row.selected === null ? 'exhausted' : 'selected'
      row.ms = Math.round(performance.now() - start)
      rows.push(row)
      console.log(index, arm, row.calls, row.tokens, row.stop)
    }
  }
} finally { await engine.close() }
assert.equal(protocol.runner, hash(new URL(import.meta.url)))
save('generations.json', rows)
const report = { protocol, seal: hash(join(directory, 'generations.json')), results: {} }
for (const arm of arms) {
  const samples = rows.filter(item => item.arm === arm)
  const metrics = { tasks: samples.length, file: 0, span: 0, candidates: 0, applicable: 0, any: 0, selected: 0, incorrect: 0, tokens: 0 }
  for (const row of samples) {
    const probes = row.index < 6 ? [-13, 1, 19] : ['   tY', 'z Q  ', ' AbC ', '']
    const checks = row.candidates.map(expression => {
      const compiled = compileScalar('def ' + names[row.index] + '(x):\n    return ' + expression)
      if (compiled && probes.every(arg => compiled.evaluate([arg]) !== undefined)) metrics.applicable++
      return probes.every(arg => compiled?.evaluate([arg]) === rules[row.index](arg))
    })
    metrics.file += Number(row.fileHit)
    metrics.span += Number(row.spanHit)
    metrics.candidates += checks.length
    metrics.any += Number(checks.some(Boolean))
    metrics.selected += Number(Boolean(checks[row.selected]))
    metrics.incorrect += Number(row.selected !== null && !checks[row.selected])
    metrics.tokens += row.tokens
  }
  report.results[arm] = metrics
}
save('report.json', report)
console.table(report.results)
