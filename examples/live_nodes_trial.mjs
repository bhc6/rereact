import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hostConfig, piCli, requireHostNode } from './repo_hosts.mjs'
import { localChat, localServer } from '../native/local.mjs'
import { stop } from '../native/run.mjs'
import { digest } from '../native/policy.mjs'

requireHostNode()
const [directory, runtime, weights, piDirectory] = process.argv.slice(2, 6).map(path => resolve(path))
const mode = process.argv[6] ?? 'follow-up'
if (!['follow-up', 'auto', 'direct'].includes(mode)) throw Error('Expected follow-up, auto or direct')
const model = mode === 'direct' ? 'rereact-local' : 'rereact'
mkdirSync(directory)
const cli = piCli(piDirectory)
const prompt = mode !== 'follow-up' ? 'Read-only source investigation. Check native/continuation.mjs for the timeout ' +
  'and entry count limit of Continuations.save. Check native/policy.mjs for the hash function used by digest. ' +
  'Report all three values with their sources. Do not edit.' :
  'Read-only source investigation. Ask peer api using rereact_consult to read native/continuation.mjs ' +
  'and find the timeout of Continuations.save. Then ask the same peer api for the entry count limit. ' +
  'Check native/policy.mjs for the hash function used by digest. Report all three values with their sources. Do not edit.'
let active
const engine = await localChat(runtime, weights, { zeroDomain: true, liveNodes: { calls: 24 },
  onInference(request) {
    active.views.push({ roles: request.messages.map(message => message.role),
      tools: request.tools?.map(tool => tool.function.name),
      input: digest(JSON.stringify(request.messages)), last: request.messages.at(-1)?.role === 'user'
        ? request.messages.at(-1).content : undefined })
  },
  onReasoning(event) { active.events.push(event) }, onUsage(tokens) { active.tokens += tokens } })
let server
try {
  server = await localServer({ respond(request, response, signal) {
    if (++active.requests > 12) throw Error('Trial request limit')
    active.history.push(request.messages.map(item => ({ role: item.role, id: item.tool_call_id,
      hash: digest(JSON.stringify(item.content ?? '')).slice(0, 12), calls: item.tool_calls?.map(call =>
        [call.id, call.function.name, digest(call.function.arguments).slice(0, 12)]) })))
    if (request.tools.some(tool => !['read', 'grep', 'edit'].includes(tool.function.name))) throw Error('Unexpected tool')
    const finish = { request: active.requests, model: request.model }
    active.completions.push(finish)
    const write = response.write.bind(response)
    response.write = (chunk, ...args) => {
      if (typeof chunk === 'string' && chunk.startsWith('data: {')) {
        const choice = JSON.parse(chunk.slice(6)).choices?.[0]
        if (choice?.delta.content !== undefined) finish.characters = choice.delta.content?.trim().length ?? 0
        if (choice?.finish_reason) finish.reason = choice.finish_reason
      }
      return write(chunk, ...args)
    }
    return engine.respond({ ...request, tools: request.tools.filter(tool => tool.function.name !== 'edit'),
      temperature: 0, max_tokens: 768, max_completion_tokens: 768 }, response, signal)
  } })
  for (const pi of [false, true]) {
    const host = pi ? 'pi' : 'dsh'
    const home = join(directory, host)
    const cwd = join(home, 'project')
    mkdirSync(join(cwd, 'native'), { recursive: true })
    for (const file of ['continuation.mjs', 'policy.mjs']) copyFileSync(join('native', file), join(cwd, 'native', file))
    const { env, args, profile } = hostConfig({ home, server, model, pi, cli, source: 'src' })
    active = { host, prompt, mode, model, events: [], history: [], views: [], completions: [], tokens: 0, requests: 0 }
    const started = performance.now()
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true })
    const chunks = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.resume()
    child.stdin.end(prompt)
    const timer = setTimeout(() => stop(child), 120000)
    try {
      active.status = await new Promise((accept, reject) => {
        child.once('error', reject)
        child.once('close', accept)
      })
    } finally {
      clearTimeout(timer)
      unlinkSync(profile)
      await engine.drain()
    }
    active.elapsedMs = Math.round(performance.now() - started)
    writeFileSync(join(home, 'host.jsonl'), Buffer.concat(chunks))
    writeFileSync(join(home, 'trace.json'), JSON.stringify(active, null, 2))
    console.log(host, active.status, active.requests, active.tokens, active.events.map(event => event.event))
  }
} finally {
  await server?.close()
  await engine.close()
}
