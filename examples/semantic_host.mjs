import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { agentProfile, dsh, stop } from '../native/run.mjs'
import { digest, save } from '../native/policy.mjs'

const [runtime, weights, arm, output, goal] = process.argv.slice(2)
if (!['native', 'unchecked', 'rereact'].includes(arm)) throw Error('Unknown arm')
const model = basename(weights, '.gguf')
const home = process.env.REREACT_HOME
mkdirSync(home)
const profile = join(home, 'profile.json')
const modules = new URL('../native/', import.meta.url)
const files = readdirSync(modules).filter(file => file.endsWith('.mjs') || file === 'package-lock.json').sort()
const trace = { runtime: digest(files.map(file => file + digest(readFileSync(new URL(file, modules)))).join('\n')),
  weights: digest(readFileSync(weights)), goal: digest(goal), arm, inferences: 0, candidates: [] }
const engine = await localChat(runtime, weights, {
  semanticChecks: arm === 'rereact',
  onInference() { trace.inferences++ },
  onCandidate(event) { trace.candidates.push(event) },
})
let server
try {
  server = await localServer({ respond(request, response, signal) {
    return engine.respond({ ...request, temperature: 0, max_tokens: 768, max_completion_tokens: 768 }, response, signal)
  } })
  const env = { ...process.env, ...server.env, DSH_HOME: home }
  const native = arm === 'native'
  const patch = agentProfile({ strategy: native ? 'native' : 'auto', model: native ? model : 'rereact',
    localId: model, gguf: weights, 'repository-repair': !native }, env)
  patch.push({ id: 'skill-filesystem', disabled: true }, { id: 'session-title-llm', disabled: true })
  save(profile, patch)
  const child = spawn(process.execPath, [dsh, 'headless', '--patch', profile, '--json', '--permission-mode',
    'workspace-write', '--approval-policy', 'ask', '-'], { env, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
  child.stdin.end(goal)
  const timer = setTimeout(() => { trace.timeout = true; stop(child) }, 90000)
  process.exitCode = await new Promise((accept, reject) => {
    child.once('error', reject)
    child.once('close', code => accept(code ?? 1))
  }).finally(() => { clearTimeout(timer); unlinkSync(profile) })
  save(output, trace)
} finally {
  await server?.close()
  await engine.close()
}
