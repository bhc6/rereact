import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { stop } from '../native/run.mjs'
import { hash, lines, sampling, seed, weightHash } from './fix_docs.mjs'
import { firstPrompt, inputHash } from './fix_docs_native.mjs'

async function run(input, out, runtime, weights, pi, arm, limit = '164') {
  assert.equal(hash(input), inputHash)
  assert.equal(hash(weights), weightHash)
  assert(['native', 'rereact', 'general', 'single'].includes(arm))
  const model = arm === 'native' ? 'rereact-local' : 'rereact'
  const cli = resolve(pi, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
  const protocol = { model, arm, input: inputHash, sampling, weights: weightHash, node: process.version, pi: hash(cli),
    runner: hash(new URL(import.meta.url)), lock: hash(join(pi, 'package-lock.json')), count: Number(limit) }
  mkdirSync(out)
  const file = name => join(out, name)
  save(file('protocol.json'), protocol)
  let active, server
  const engine = await localChat(runtime, weights, { zeroDomain: ['general', 'single'].includes(arm),
    recursion: arm !== 'single', onInference() { active.calls++ } })
  try {
    server = await localServer({ respond(request, response, signal, settings) {
      assert.equal(request.model, model)
      assert(!request.tools.length && !active.request)
      assert(request.messages.some(message => JSON.stringify(message.content).includes(JSON.stringify(active.prompt).slice(1, -1))))
      active.request = digest(JSON.stringify(request.messages))
      return engine.respond({ ...request, ...sampling, seed: active.seed, max_completion_tokens: sampling.max_tokens },
        response, signal, settings)
    } }, { port: 0 })
    for (const [index, { source }] of lines(input).slice(0, protocol.count).entries()) {
      const cwd = mkdtempSync(join(tmpdir(), 'rr-pi-'))
      const config = join(cwd, 'agent')
      mkdirSync(config)
      save(join(config, 'models.json'), { providers: { local: { baseUrl: server.env.REREACT_BASE_URL,
        api: 'openai-completions', apiKey: '$REREACT_API_KEY', models: [{ id: model, reasoning: false,
          contextWindow: 32768, maxTokens: 768, input: ['text'] }] } } })
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(path|pathext|systemroot|windir|temp|tmp|comspec|userprofile|home|appdata|localappdata|programfiles|programdata|systemdrive)$/i.test(name)))
      active = { prompt: await firstPrompt(source), seed: seed(index), calls: 0 }
      const started = performance.now()
      const child = spawn(process.execPath, [cli, '--offline', '--agent-dir', config, '--no-session', '--no-tools',
        '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files',
        '--model', 'local/' + model, '--mode', 'json', '--print'], {
        cwd, env: { ...env, ...server.env }, windowsHide: true })
      const chunks = [], errors = []
      child.stdout.on('data', chunk => chunks.push(chunk))
      child.stderr.on('data', chunk => errors.push(chunk))
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
      child.stdin.end(active.prompt)
      const timer = setTimeout(() => stop(child), 90000)
      const status = await new Promise((accept, reject) => {
        child.once('error', reject)
        child.once('close', accept)
      }).finally(() => clearTimeout(timer))
      const transcript = Buffer.concat(chunks)
      writeFileSync(file(index + '.jsonl'), transcript, { flag: 'wx' })
      assert(active.request && active.calls, 'No inference at ' + index + ' ' + Buffer.concat(errors).toString().slice(-200))
      const record = { index, status, seed: active.seed, calls: active.calls, request: active.request,
        prompt: digest(active.prompt), transcript: digest(transcript), ms: Math.round(performance.now() - started) }
      appendFileSync(file('events.jsonl'), JSON.stringify(record) + '\n', { flush: true })
      if (index === 0 || (index + 1) % 16 === 0) console.log(index + 1, arm, status, active.calls)
    }
    save(file('audit.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')) })
  } finally {
    await server?.close()
    await engine.close()
  }
}
if (import.meta.main) await run(...process.argv.slice(2))
