import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { digest, integer, save } from './policy.mjs'
import { execute, reviewAnswer, setup } from './run.mjs'
import { catalog } from './models.mjs'
import { transfer } from './workspace.mjs'

export const name = 'rereact-panel'
export const inject = ['webServer', 'workspaceRegistry', 'sessions', 'agentDefaultModel', 'llm', 'configEditor']
const endpoint = '/rereact/panel'
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const optional = path => existsSync(path) ? read(path) : undefined
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxPatch = 512 * 1024

function view(report) {
  if (!report) return
  const { active, queued, calls, peak, tokens, cached, deliveries, stale, checks, receipts, tasks } = report
  return { active, queued, calls, peak, tokens, cached, deliveries, stale,
    checks: checks.map(({ phase, status, exitCode }) => ({ phase, status, exitCode })),
    tasks: tasks.map(({ id, key, depth, requester, owner, status, summary, sources, expired }) => ({
      id, key, depth, requester, owner, status, expired, summary: expired ? undefined : summary,
      sources: sources?.map(({ path, version, offset, count }) => ({ path, version, offset, count })),
      receipts: receipts.filter(receipt => receipt.task === id).map(receipt => receipt.status),
    })) }
}

export function panel(config, run = execute) {
  const { home, plan, check, editable = [] } = config
  const choices = new Map()
  const groups = []
  for (const [provider, profile] of Object.entries(plan?.providers ?? {})
    .concat(plan?.official ? [['deepseek-official', undefined]] : [])) {
    const models = catalog(provider, profile).map(({ id, name }) => {
      const key = provider + '/' + id
      const destination = digest(JSON.stringify([key, profile?.baseURL]))
      choices.set(key, { destination, selection: { provider, model: id }, providers: profile ? { [provider]: profile } : {} })
      return { key, name: name ?? id }
    })
    groups.push({ name: profile?.displayName ?? 'DeepSeek API', models })
  }
  const initial = plan?.selection && plan.selection.provider + '/' + plan.selection.model
  const root = realpathSync.native(config.root)
  setup(root, home)
  if (Boolean(check?.trim()) !== Boolean(editable.length)) throw Error('Pair edits with a verification command')
  const checkId = check && digest(check).slice(0, 12)
  const limits = { calls: integer(config.calls, 16, 256), parallel: integer(config.parallel, 2, 8) }
  const file = join(home, 'panel-' + digest(root) + '.json')
  const saved = optional(file)
  if (saved && (saved.schema !== 1 || !Array.isArray(saved.runs) ||
    !saved.runs.every(row => uuid.test(row.id) && typeof row.task === 'string'))) throw Error('Unsupported ReReAct panel history')
  const history = saved?.runs ?? []
  for (const row of history) {
    if (['running', 'canceling'].includes(row.status)) row.status = 'interrupted'
  }
  const store = () => save(file, { schema: 1, runs: history })
  let active
  function canResume(row) {
    if (row?.status !== 'read-only' || !row.session) return false
    if (!row.choice) return !initial && row.model === (config.model ?? 'DSH')
    const route = choices.get(row.choice)
    return Boolean(route && route.destination === row.destination && route.selection.model === row.model)
  }
  function permitted(row, plan) {
    return Boolean(row.write && check && row.check === check && plan.root === root &&
      plan.editable.length && plan.editable.every(path => editable.includes(path)))
  }
  function snapshot(id, review = false) {
    const row = id ? history.find(entry => entry.id === id) : history[0]
    if (id && !row) throw Error('unknown')
    const state = {
      workspace: basename(root), model: config.plan?.selection?.model ?? config.model ?? 'DSH', groups, initial,
      strategy: config.strategy ?? 'auto',
      guided: Boolean(config.guided), local: Boolean(config.local), limits, single: Boolean(config.single),
      editable, checkId, busy: active?.id, history: history.map(({ id, task, status, started }) =>
        ({ id, title: task.slice(0, 72), status, started })),
    }
    if (!row) return state
    const dir = join(home, row.id)
    const report = optional(join(dir, 'report.json'))
    const plan = optional(join(dir, 'plan.json'))
    const status = ['verified', 'applied', 'reverted'].includes(row.status) ? plan?.status ?? 'interrupted' : row.status
    const { task, started, finished, calls, parallel, single, write, text } = row
    const current = state.current = { id: row.id, task, started, finished, calls, parallel, single, write, text,
      model: row.model, choice: row.choice, status, report: view(report), checkId: row.check && digest(row.check).slice(0, 12) }
    current.canResume = canResume(row)
    if (status === 'read-only' && !write) current.composition = reviewAnswer(root, report)
    if (!active || active.id !== row.id) {
      if (current.report) Object.assign(current.report, { active: 0, queued: 0 })
    }
    if (review && ['verified', 'applied'].includes(status)) {
      const patch = join(dir, 'changes.patch')
      if (statSync(patch).size > maxPatch) current.large = true
      else {
        const bytes = readFileSync(patch)
        if (digest(bytes) !== plan.patch || plan.root !== root) throw Error('changed')
        current.diff = bytes.toString('utf8')
        current.digest = plan.patch
        current.canTransfer = permitted(row, plan)
      }
    }
    return state
  }

  function start(input) {
    if (active || typeof input.task !== 'string' || !input.task.trim() || input.task.length > 16000)
      throw Error('invalid')
    if (['single', 'write'].some(key => key in input && typeof input[key] !== 'boolean') ||
        ['calls', 'parallel'].some(key => key in input && !Number.isSafeInteger(input[key])) ||
        ('resume' in input && !uuid.test(input.resume))) throw Error('invalid')
    const previous = input.resume && history.find(row => row.id === input.resume)
    const choice = input.choice ?? previous?.choice ?? initial
    const route = choices.get(choice)
    if (('choice' in input && typeof input.choice !== 'string') || (choice !== undefined && !route)) throw Error('invalid')
    const model = route?.selection.model ?? config.model
    if (input.resume && (!canResume(previous) || previous.choice !== choice)) throw Error('invalid')
    if (input.write && (!check || !editable.length || previous)) throw Error('invalid')
    const id = randomUUID()
    const row = {
      id, task: input.task.trim(), started: Date.now(), status: 'running',
      calls: integer(input.calls, limits.calls, limits.calls),
      parallel: integer(input.parallel, limits.parallel, limits.parallel),
      single: Boolean(config.single || input.single), write: Boolean(input.write),
      model: model ?? 'DSH', choice, destination: route?.destination, check: input.write ? check : undefined,
    }
    const values = { calls: row.calls, parallel: row.parallel, single: row.single, model, plan: route, local: Boolean(config.local),
      check: row.check, edit: row.write ? editable : [], resume: previous?.session }
    const controller = new AbortController()
    history.unshift(row)
    history.splice(50)
    store()
    active = { id, controller }
    active.done = Promise.resolve().then(() => run({
      root, home, task: row.task, values, id, env: process.env, signal: controller.signal,
    })).then(({ result }) => {
      controller.signal.throwIfAborted()
      row.status = result.status
      row.session = result.session
      row.text = result.text
    }).catch(() => {
      row.status = controller.signal.aborted ? 'canceled' : 'failed'
    }).finally(() => {
      row.finished = Date.now()
      active = undefined
      store()
    })
    return id
  }

  function change(input) {
    if (input.action === 'start') return start(input)
    const row = history.find(entry => entry.id === input.id)
    if (!row) throw Error('unknown')
    if (input.action === 'cancel' && active?.id === row.id) {
      row.status = 'canceling'
      active.controller.abort()
    } else {
      const reverse = input.action === 'undo'
      if (active || (!reverse && input.action !== 'apply') || !input.digest) throw Error('invalid')
      const dir = join(home, row.id)
      const plan = read(join(dir, 'plan.json'))
      if (!['verified', 'applied'].includes(row.status) || plan.status !== (reverse ? 'applied' : 'verified') ||
          plan.patch !== input.digest || !permitted(row, plan) ||
          statSync(join(dir, 'changes.patch')).size > maxPatch) throw Error('invalid')
      transfer(root, dir, reverse)
      row.status = reverse ? 'reverted' : 'applied'
    }
    store()
    return row.id
  }
  return { change, snapshot, close() { active?.controller.abort(); return active?.done } }
}

export function routeFor(service, server) {
  return { path: endpoint, kind: 'exact', auth: 'required', async handler(req, res, peer) {
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' })
      res.end(JSON.stringify(body))
    }
    const origin = server.getOrigin()
    if (peer?.principal?.kind !== 'owner' || req.headers.host !== new URL(origin).host ||
        req.headers['x-rereact'] !== '1' || (req.headers.origin && req.headers.origin !== origin))
      return send(403, { error: 'forbidden' })
    try {
      if (req.method === 'GET') {
        const query = new URL(req.url, origin).searchParams
        return send(200, service.snapshot(query.get('id'), query.get('review') === '1'))
      }
      if (req.method !== 'POST') return send(405, { error: 'method' })
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json')
        return send(403, { error: 'forbidden' })
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 65536) return send(413, { error: 'size' })
      }
      const input = JSON.parse(body)
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key =>
        !['id', 'action', 'task', 'single', 'parallel', 'calls', 'write', 'resume', 'digest', 'choice'].includes(key)))
        return send(400, { error: 'input' })
      const id = service.change(input)
      send(200, service.snapshot(id))
    } catch {
      send(409, { error: 'conflict' })
    }
  } }
}

export async function apply(ctx, config) {
  if (ctx.webServer.host !== '127.0.0.1') throw Error('ReReAct panel requires IPv4 loopback')
  await ctx.workspaceRegistry.initializeDefault(async () => config.root)
  const plan = config.plan
  if (plan?.selection) {
    const saved = ctx.agentDefaultModel.currentSelection()
    const profile = plan.providers[saved.provider]
    const configured = profile || (plan.official && saved.provider === 'deepseek-official')
    const valid = configured && catalog(saved.provider, profile).some(entry => entry.id === saved.model)
    if (valid && !config.chooseDefault) plan.selection = { provider: saved.provider, model: saved.model }
    else if (saved.provider !== plan.selection.provider || saved.model !== plan.selection.model) {
      void ctx.get('loader').await().then(() => ctx.agentDefaultModel.saveSelection(plan.selection))
        .catch(() => ctx.logger.warn('Unable to set the initial model. Select a model in the DSH composer.'))
    }
  }
  const service = panel(config)
  ctx.effect(() => {
    const remove = ctx.webServer.register(routeFor(service, ctx.webServer))
    return () => { remove(); return service.close() }
  }, 'ReReAct panel')
}
