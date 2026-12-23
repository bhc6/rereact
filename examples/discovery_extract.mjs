import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { functionScope } from '../native/function-scope.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { save } from '../native/policy.mjs'
import { hash } from './fix_docs.mjs'

const { parseExpressionAt } = createRequire(new URL('../native/package.json', import.meta.url))('acorn')

export function extract(scope, text) {
  if (!text || text.length > 16384) return
  const start = text.indexOf(scope.signature)
  if (start < 0 || start !== text.lastIndexOf(scope.signature)) return
  try {
    const expression = parseExpressionAt(text, start, { ecmaVersion: 'latest' })
    if (expression.type !== 'FunctionExpression' || expression.id?.name !== scope.name) return
    const content = '\x60\x60\x60js\n' + text.slice(start, expression.end) + '\n\x60\x60\x60'
    return scope.merge({ content })
  } catch {}
}

async function replay(directory, out) {
  const read = name => JSON.parse(readFileSync(join(directory, name)))
  const seal = read('seal.json')
  assert.equal(seal.predictions, hash(join(directory, 'predictions.json')))
  assert.equal(seal.registration, hash(join(directory, 'registration.json')))
  assert.equal(read('registration.json').public, hash(join(directory, 'public.json')))
  mkdirSync(out)
  for (const name of ['registration.json', 'public.json']) copyFileSync(join(directory, name), join(out, name))
  const predictions = read('predictions.json')
  const tasks = read('public.json')
  for (const [index, row] of predictions.entries()) {
    const task = tasks[index]
    assert.equal(row.id, task.id)
    const scopes = ['transform.js', 'index.js'].map(path => functionScope(task.files[path]))
    for (const arm of ['joint', 'split']) {
      const item = row[arm]
      const choices = scopes.map(() => [])
      for (const [position, call] of item.calls.entries()) {
        for (const [part, scope] of scopes.entries()) {
          if (arm === 'split' && position % scopes.length !== part) continue
          const code = extract(scope, call.content)
          if (code) choices[part].push({ code, position })
        }
      }
      item.proposals = choices.map(group => group.length)
      item.checks = 0
      for (const left of choices[0]) for (const right of choices[1]) {
        if (item.visible || arm === 'joint' && left.position !== right.position) continue
        const code = [task.files['config.js'], left.code, right.code].join('\n')
        item.checks++
        item.code = code
        item.visible = Boolean((await checkExamples('run', code, task.examples, AbortSignal.timeout(2000)))?.every(Boolean))
      }
    }
  }
  save(join(out, 'predictions.json'), predictions)
  save(join(out, 'seal.json'), { registration: seal.registration, original: seal.predictions,
    extraction: hash(new URL(import.meta.url)), predictions: hash(join(out, 'predictions.json')) })
}

if (import.meta.main) await replay(...process.argv.slice(2))
