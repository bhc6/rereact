import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { digest } from '../native/policy.mjs'
import { planModels } from '../native/models.mjs'

const [directory, model] = process.argv.slice(2)
const raw = readFileSync(join(directory, 'blind.jsonl'), 'utf8')
if (digest(raw) !== 'd22c259c2c621f74021692df02df4d3bd0dd622dd43b1f7373ac40bfe5e4485a')
  throw Error('Unexpected blind dataset')
const env = parseEnv(readFileSync('.env', 'utf8'))
if (!(await planModels(env, AbortSignal.timeout(8000)))?.includes(model)) throw Error('Model unavailable')
const endpoint = env.QWEN_TOKEN_PLAN_BASE_URL.replace(/\/$/, '') + '/chat/completions'
const target = join(directory, model + '.jsonl')
const tasks = raw.trimEnd().split('\n').map(JSON.parse)
writeFileSync(target, '', { flag: 'wx' })
for (const [index, task] of tasks.entries()) {
  const body = JSON.stringify({ model, messages: task.messages, tools: task.tools, max_tokens: 192,
    temperature: 0, enable_thinking: false })
  const start = performance.now()
  let entry
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: {
        Authorization: 'Bearer ' + env.QWEN_TOKEN_PLAN_API_KEY, 'Content-Type': 'application/json' },
        body, redirect: 'error', signal: AbortSignal.timeout(30000) })
      if (response.status === 429 || response.status >= 500) throw Error('Retry')
      if (!response.ok) {
        entry = { status: 'http-' + response.status }
        break
      }
      const result = await response.json()
      const choice = result.choices[0]
      entry = { status: choice.finish_reason, served: result.model, tokens: result.usage?.total_tokens,
        calls: choice.message.tool_calls?.map(call => call.function) ?? [], text: Boolean(choice.message.content?.trim()) }
      break
    } catch {
      await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 1000))
    }
  }
  entry ??= { status: 'error' }
  appendFileSync(target, JSON.stringify({ id: task.id, request: digest(body), ms: Math.round(performance.now() - start),
    ...entry }) + '\n', { flush: true })
  if (index % 25 === 0) console.log(index + 1, entry.status)
  if (index === 0 && !entry.calls) throw Error('Initial request failed')
}
