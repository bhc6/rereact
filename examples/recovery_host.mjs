import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { agentProfile, dsh, stop } from '../native/run.mjs'

const [out, runtime, weights] = process.argv.slice(2)
const model = 'Qwen3-0.6B-Q8_0'
const expected = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
if (!weights || digest(readFileSync(weights)) !== expected) throw Error('Unexpected local weights')
const random = () => randomBytes(6).toString('hex')
const transfer = process.argv.includes('--transfer')
const confirmation = process.argv.includes('--confirmation')
if (transfer && confirmation) throw Error('Select one trial')
const symbols = confirmation ? ['archiveTier', 'NOTIFY_MODE', 'LOG_DOMAIN', 'cachePolicy', 'eventBus', 'AUTH_STYLE',
  'TASK_LANE', 'dataPlane', 'clusterId', 'REPORT_THEME', 'BUILD_TRACK', 'localeCode']
  : transfer ? ['outputGroup', 'PAGE_LAYOUT', 'SIGNAL_ROUTE', 'storeName', 'runtimeZone', 'DEFAULT_VIEW',
  'PRINT_QUEUE', 'sourceAlias', 'buildFlavor', 'DEPLOY_TRACK', 'APP_LOCALE', 'syncLabel']
  : ['BATCH_KEY', 'shiftLabel', 'queueAlias', 'SYNC_ZONE', 'BUILD_CHANNEL', 'themeName',
  'searchRegion', 'IMPORT_TAG', 'ACCESS_MODE', 'storageGroup', 'reportScope', 'DEFAULT_POOL']
const tasks = symbols.map((symbol, index) => {
  const language = index % 2 ? 'zh' : 'en'
  const kind = ['lookup', 'moved', 'known'][Math.floor(index / 2) % 3]
  const path = 'src/' + random() + (confirmation ? '.ts' : transfer ? '.py' : '.js')
  const hint = kind === 'known' ? path : 'config.js'
  const goal = language === 'en'
    ? 'Search the project for the value of ' + symbol + '. ' +
      (kind === 'known' ? 'Read ' + hint + '. ' : kind === 'moved' ? 'It may have moved from config.js. ' : '') +
      'Verify using the available tools. Output only the raw value.'
    : '请用工具在项目中查找 ' + symbol + ' 的值。' +
      (kind === 'known' ? '读取 ' + hint + '。' : kind === 'moved' ? '原来的 config.js 可能已移动。' : '') +
      '仅输出原始值。'
  const prompt = confirmation ? (language === 'en'
    ? 'Inspect the workspace and locate ' + symbol + '. ' +
      (kind === 'known' ? 'Read ' + hint + '. ' : kind === 'moved' ? 'It used to live in defaults.ts. ' : '') +
      'Check the definition with tools. Give only the string.'
    : '请用工具搜索代码库里的 ' + symbol + '。' +
      (kind === 'known' ? '读取 ' + hint + '。' : kind === 'moved' ? '先前在 defaults.ts 里。' : '') +
      '仅回复该值。') : !transfer ? goal : language === 'en'
    ? 'Find the setting ' + symbol + ' in this repository. ' +
      (kind === 'known' ? 'Read ' + hint + '. ' : kind === 'moved' ? 'The old settings.py may be gone. ' : '') +
      'Use tools to check. Return only its value.'
    : '请检查仓库中 ' + symbol + ' 的实际配置。' +
      (kind === 'known' ? '读取 ' + hint + '。' : kind === 'moved' ? '旧的 settings.py 可能不存在了。' : '') +
      '用工具核对， 只返回字符串本身。'
  return { symbol, kind, language, path, goal: prompt, value: random() }
})
mkdirSync(out)
const root = realpathSync.native(out)
const file = join(root, 'events.jsonl')
const fixtures = join(root, 'fixtures.json')
save(fixtures, tasks)
writeFileSync(file, '', { flag: 'wx' })

async function run(cwd, home, strategy, goal, env) {
  const patch = join(home, 'profile.json')
  save(patch, agentProfile({ strategy: strategy === 'native' ? 'native' : 'auto', localId: model, gguf: weights,
    model: strategy === 'native' ? model : 'rereact' }, env))
  const child = spawn(process.execPath, [dsh, 'headless', '--patch', patch, '--json',
    '--permission-mode', 'read-only', '--approval-policy', 'ask', '-'], {
    cwd, windowsHide: true, env: { ...process.env, ...env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
  })
  const chunks = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.stderr.resume()
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
  child.stdin.end(goal)
  let timeout = false
  const timer = setTimeout(() => { timeout = true; stop(child) }, 45000)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => { clearTimeout(timer); unlinkSync(patch) })
  const stream = Buffer.concat(chunks).toString('utf8')
  const events = stream.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line))
  writeFileSync(join(home, 'transcript.jsonl'), stream, { flag: 'wx' })
  return { timeout, code, transcript: digest(stream), tools: events.filter(event => event.type === 'tool_call')
    .map(event => event.tool), status: events.find(event => event.type === 'final')?.reason?.kind }
}

const options = { refocus: true }
const engine = await localChat(runtime, weights, options)
let server, current
try {
  server = await localServer({ respond(request, response, signal) {
    if (request.tools?.length) current.push({ model: request.model, prompt: digest(JSON.stringify(request.messages)) })
    return engine.respond(request, response, signal)
  } })
  for (const [index, { symbol, path, goal, value }] of tasks.entries()) {
    const cwd = join(root, 'repo-' + index)
    mkdirSync(join(cwd, 'src'), { recursive: true })
    writeFileSync(join(cwd, path), confirmation ? "const " + symbol + " = '" + value + "';\n"
      : (transfer ? '' : 'export const ') + symbol + ' = "' + value + '"\n')
    writeFileSync(join(cwd, 'src/index.js'), 'export const APP_NAME = "example"\n')
    writeFileSync(join(cwd, 'README.md'), 'Project settings live in src.\n')
    execFileSync('git', ['init', '--quiet'], { cwd, windowsHide: true })
    const arms = ['native', 'control', 'auto']
    const offset = (index + Math.floor(index / 6)) % arms.length
    for (const strategy of [...arms.slice(offset), ...arms.slice(0, offset)]) {
      const home = join(root, strategy + '-' + index)
      mkdirSync(home)
      current = []
      options.refocus = strategy !== 'control'
      const start = performance.now()
      const result = await run(cwd, home, strategy, goal, server.env)
      const trial = { index, strategy, refocus: options.refocus, ...result, requests: current,
        ms: Math.round(performance.now() - start) }
      appendFileSync(file, JSON.stringify(trial) + '\n', { flush: true })
      console.log(index, strategy, result.code, result.status, result.tools.join(','), trial.ms)
    }
  }
  save(join(root, 'audit.json'), { fixtures: digest(readFileSync(fixtures)), events: digest(readFileSync(file)),
    verified: tasks.length * 3, weights: expected })
} finally {
  await server?.close()
  await engine.close()
}
