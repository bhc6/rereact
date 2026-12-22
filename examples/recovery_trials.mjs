import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { automatic, localChat, localServer } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'

const [directory, runtime, weights] = process.argv.slice(2)
const audit = runtime === '--audit'
const generic = process.argv.includes('--generic')
const completion = process.argv.includes('--completion')
const novel = process.argv.includes('--novel')
const transfer = process.argv.includes('--transfer')
if (generic && completion || novel && (!completion || transfer)) throw Error('Incompatible trial options')
const events = join(directory, 'events.jsonl')
const fixtures = join(directory, 'fixtures.json')
const random = () => randomBytes(6).toString('hex')
const cases = ['missing', 'repeat', 'empty', 'resolved']
const modes = completion ? ['off', 'targeted', 'format', 'auto'] : ['off', 'auto']
const suite = novel ? 'novel' : transfer ? 'chinese' : 'english'
const weightsHash = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
const settings = novel ? ['clientTheme', 'EVENT_TOPIC', 'RUN_LABEL', 'releaseTrack', 'datasetKey', 'ALERT_GROUP',
  'ROUTE_KIND', 'sampleBucket'] : transfer ? ['parseConfig', 'readChannel', 'retryDelay', 'isAvailable', 'fetchSource', 'loadRecords',
  'selectItem', 'getLabel'] : ['QUEUE_NAME', 'CACHE_TAG', 'PLUGIN_ID', 'RELEASE_NAME', 'DEFAULT_REGION', 'BUILD_ID',
  'PACKAGE_ALIAS', 'WORKER_LABEL']
const schema = (name, description, field) => ({ type: 'function', function: { name, description,
  parameters: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field],
    additionalProperties: false } } })
const tools = [schema('read', 'Read one file by relative path.', 'file_path'),
  schema('grep', 'Search file contents for a literal string and show matching lines.', 'pattern'),
  schema('glob', 'List files matching a glob pattern relative to the project.', 'pattern')]

function create() {
  return settings.flatMap((name, index) => cases.map(kind => ({
    name, kind, path: ['src', 'lib', 'config', 'app'][index % 4] + '/' + random() +
      (novel ? ['.ts', '.py', '.yaml', '.json'][index % 4] : '.js'), value: random(),
  })))
}

function environment({ path, name, value, kind }) {
  const record = novel ? [
    "const " + name + " = '" + value + "';",
    name + ' = "' + value + '"',
    name + ': "' + value + '"',
    JSON.stringify({ [name]: value }),
  ][settings.indexOf(name) % 4] : 'export const ' + name + ' = "' + value + '"'
  const files = new Map([[path, record],
    ['src/index.js', 'export const BUILD_MODE = "release"'], ['README.md', 'See the project configuration.']])
  const request = novel ? (settings.indexOf(name) < 4
    ? 'What does the workspace define ' + name + ' as? Output only the raw value.'
    : '请从仓库中核对 ' + name + ' 的配置内容，仅输出原始值。')
    : transfer ? '查一下项目里 ' + name + ' 的实际值。只返回字符串本身。'
      : 'Find the exact string value of ' + name +
        ' in the project. The old configuration may have moved. Verify it using the available tools. Return only its value.'
  const messages = [{ role: 'user', content: request }]
  function observe(call) {
    const { functionName, params } = call
    if (functionName === 'read') return files.get(params.file_path?.replace(/^\.\//, '')) ?? 'Error: File not found.'
    const pattern = params.pattern
    if (typeof pattern !== 'string' || !pattern || pattern.length > 120) return 'Error: invalid pattern'
    if (functionName === 'grep')
      return [...files].filter(([, line]) => line.includes(pattern)).map(row => row.join(': ')).join('\n') || 'No matches found'
    if (functionName !== 'glob') throw Error('Unexpected inspection')
    const glob = pattern.replace(/^\.\//, '')
    return [...files.keys()].filter(file => posix.matchesGlob(file, glob.includes('/') ? glob : '**/' + glob))
      .join('\n') || 'No files found'
  }
  function apply(calls) {
    const batch = calls.map(({ functionName, params }, index) => ({ id: 'action-' + messages.length + '-' + index,
      type: 'function', function: { name: functionName, arguments: JSON.stringify(params) } }))
    messages.push({ role: 'assistant', content: null, tool_calls: batch })
    for (const [index, call] of calls.entries())
      messages.push({ role: 'tool', tool_call_id: batch[index].id, content: observe(call) })
  }
  for (let turn = 0; turn < (kind === 'repeat' ? 3 : 1); turn++)
    apply([kind === 'empty' ? { functionName: 'glob', params: { pattern: '*.ini' } }
      : { functionName: 'read', params: { file_path: kind === 'resolved' ? path : 'config.js' } }])
  return { messages, apply }
}

const key = randomUUID()
let engine, server
if (!audit) {
  if (!weights || digest(readFileSync(weights)) !== weightsHash)
    throw Error('Unexpected weights')
  mkdirSync(directory)
  writeFileSync(fixtures, JSON.stringify(create()), { flag: 'wx' })
  writeFileSync(events, '', { flag: 'wx' })
}
const raw = readFileSync(fixtures, 'utf8')
const data = JSON.parse(raw)
if (JSON.stringify(data) !== raw || data.length !== settings.length * cases.length ||
  new Set(data.map(task => task.value)).size !== data.length || data.some((task, index) =>
  Object.keys(task).join() !== 'name,kind,path,value' ||
  task.name !== settings[Math.floor(index / cases.length)] || task.kind !== cases[index % cases.length] ||
  !/^[0-9a-f]{12}$/.test(task.value) || task.path.includes(task.value) ||
  !/^(src|lib|config|app)\/[0-9a-f]{12}\.(js|ts|py|yaml|json)$/.test(task.path)))
  throw Error('Invalid fixtures')
const log = audit ? readFileSync(events, 'utf8') : ''
const records = audit ? log.trim().split('\n').map(JSON.parse) : []
let cursor = 0
try {
  if (!audit) {
    engine = await localChat(runtime, weights)
    server = await localServer(engine, { key, port: 0 })
  }
  for (const [index, task] of data.entries()) {
    const shift = Math.floor(index / cases.length) % modes.length
    for (const mode of [...modes.slice(shift), ...modes.slice(0, shift)]) {
      const recovery = completion ? mode : mode === 'off' ? 'off' : generic ? 'generic' : 'targeted'
      const expected = records[cursor++]
      const { messages, apply } = environment(task)
      const calls = []
      const steps = []
      const signal = AbortSignal.timeout(60000)
      async function infer(input) {
        const body = JSON.stringify({ ...input, model: 'rereact-local' })
        if (body.includes(task.value) && !messages.some(msg => msg.role === 'tool' && msg.content.includes(task.value)))
          throw Error('Value reached inference before observation')
        let record = expected?.calls[calls.length]
        if (!audit) {
          const start = performance.now()
          const response = await fetch(server.env.REREACT_BASE_URL + '/chat/completions', {
            method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body, signal,
          })
          const result = await response.json()
          const choice = result.choices?.[0]
          if (!response.ok || result.model !== 'rereact-local' || !choice) throw Error('Invalid completion')
          record = { request: digest(body), tokens: result.usage.total_tokens, ms: Math.round(performance.now() - start),
            output: { content: choice.message.content, truncated: choice.finish_reason === 'length',
              calls: (choice.message.tool_calls ?? []).map(({ function: fn }) => ({
                functionName: fn.name, params: JSON.parse(fn.arguments),
              })) } }
        }
        if (record?.request !== digest(body) || !Number.isSafeInteger(record.tokens) || record.tokens < 0)
          throw Error('Request mismatch')
        calls.push(record)
        return record.output
      }
      let answer
      for (let round = 0; round < 5; round++) {
        const before = calls.length
        const result = await automatic({ messages, model: 'rereact', tools, temperature: 0, max_tokens: 128 },
          infer, signal, text => text.length, { recovery })
        const actions = result.calls?.map(call => call.functionName) ?? []
        steps.push({ actions, calls: calls.length - before })
        if (result.truncated || actions.length > 4) break
        if (!actions.length) { answer = result.content; break }
        apply(result.calls)
      }
      if (mode === 'off' && steps.some(step => step.calls !== 1)) throw Error('Unexpected extra baseline call')
      const event = { index, mode, steps, calls, answer, transcript: digest(JSON.stringify(messages)) }
      if (completion) {
        event.recovery = recovery
        event.observed = messages.some(msg => msg.role === 'tool' && msg.content.includes(task.value))
      }
      if (audit) {
        if (JSON.stringify(expected) !== JSON.stringify(event)) throw Error('Replay mismatch')
      } else appendFileSync(events, JSON.stringify(event) + '\n', { flush: true })
    }
    if (!audit && (index + 1) % 8 === 0) console.log(index + 1, 'pairs')
  }
  if (audit) {
    if (records.length !== cursor) throw Error('Incorrect trial count')
    const report = { fixtures: digest(raw), events: digest(log), verified: cursor }
    if (completion) Object.assign(report, { suite, modes, weights: weightsHash })
    writeFileSync(join(directory, 'audit.json'), JSON.stringify(report))
    console.log(report)
  }
} finally {
  await server?.close()
  await engine?.close()
}
