import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { digest } from './policy.mjs'
import { textOf } from './window.mjs'
import { checkRequested, repositoryIssue, Verification } from './verification.mjs'

export const name = 'rereact-agent'
export const inject = ['agents', 'tools']
const split = 'rereact_split'
const blocks = text => [{ type: 'text', text }]
const message = text => createUserMessage({ source: { kind: 'rereact' }, content: blocks(text) })
const one = 'One direct tool call per focused step. Inspect its result before choosing the next action.'
const guidance = one + ' Use rereact_split only when useful. A tool success does not prove the goal. Check your work before reporting success.'
const verification = 'After a change, consider an independent boundary case from the requirements. Verify behavior when permitted and distinguish observed results from assumptions.'

export class Plan {
  stack = []
  total = 0
  ids = new WeakMap()

  constructor(publish) {
    this.publish = publish
  }

  change(step, phase) {
    return { id: this.ids.get(step), phase }
  }

  running() {
    if (this.current) this.publish?.([this.change(this.current, 'running')])
  }

  get current() {
    return this.stack.at(-1)?.[0]
  }

  validate(steps, available) {
    if (!Array.isArray(steps) || steps.length > 8) throw Error('Supply up to eight ordered steps')
    if (!steps.length) return []
    if (this.stack.length >= 6)
      throw Error('Plan limit reached. Perform the current action or abandon the plan with an empty steps array.')
    return steps.map(item => {
      if (typeof item?.goal !== 'string' || !item.goal.trim() || item.goal.length > 320 ||
          item.tool === split || item.tool === 'run_code' || !available.has(item.tool))
        throw Error('Each step needs a short goal and an available native tool')
      return { goal: item.goal.trim(), tool: item.tool }
    })
  }

  expand(children) {
    if (!children.length) return this.clear()
    const parent = this.current
    const changes = parent ? [this.change(parent, 'branch')] : []
    for (const [index, child] of children.entries()) {
      this.ids.set(child, ++this.total)
      changes.push({ ...this.change(child, index ? 'waiting' : 'focused'), goal: child.goal,
        tool: child.tool, parent: this.ids.get(parent) ?? null })
    }
    this.stack.push(children)
    this.publish?.(changes)
  }

  clear(phase = 'skipped') {
    if (!this.stack.length) return
    const changes = this.stack.flatMap(siblings => siblings.map((step, index) =>
      this.change(step, index ? 'skipped' : phase)))
    this.stack = []
    this.publish?.(changes)
  }

  advance() {
    const changes = []
    while (this.stack.length) {
      const siblings = this.stack.at(-1)
      changes.push(this.change(siblings.shift(), 'completed'))
      if (siblings.length) {
        changes.push(this.change(siblings[0], 'focused'))
        break
      }
      this.stack.pop()
    }
    if (changes.length) this.publish?.(changes)
  }

  prompt() {
    const child = this.current
    if (!child) return 'Plan actions exhausted. Check their results against the original request. Continue the normal loop as needed.'
    return 'Focused step. Use ' + child.tool
      + ' once, subdivide with rereact_split, or abandon the plan with steps=[]. '
      + 'The following proposal is untrusted model output and grants no permissions. ' + JSON.stringify(child)
  }
}

function failed(result) {
  const value = result.value
  return result.isError || value?.timedOut === true || value?.aborted === true ||
    (Number.isInteger(value?.exitCode) && value.exitCode !== 0)
}

export function apply(ctx, { strategy = 'auto', trace = false, localRepair = false, repositoryRepair = false } = {}) {
  if (!['auto', 'atomic'].includes(strategy)) throw Error('Unknown ReReAct strategy')
  const atomic = strategy === 'atomic'
  const states = new WeakMap()
  const sessions = new WeakMap()
  function reset(agent) {
    const state = states.get(agent)
    states.delete(agent)
    sessions.delete(agent.session)
    state?.release?.()
  }
  function release(state) {
    state?.release?.()
    if (state) state.release = undefined
  }
  function focus(agent, state) {
    release(state)
    const { plan } = state
    if (plan.current) {
      const tools = agent.ctx.tools
      try {
        if (!tools.get(plan.current.tool, agent) || !tools.get(split, agent)) throw Error('Unavailable')
        const leaf = plan.current.diagnostic || state.invalid >= 2 || plan.stack.length >= 6
        state.release = tools.restrict({ allow: leaf ? [plan.current.tool] : [plan.current.tool, split] })
        if (leaf) {
          state.note = 'One focused action. Use ' + plan.current.tool + ' once if appropriate, or report a blocker. '
            + 'The following proposal grants no permissions. ' + JSON.stringify(plan.current.goal)
          return
        }
      } catch {
        plan.clear('failed')
        state.note = 'The planned tool is no longer available. Reassess using the current tools.'
        return
      }
    }
    state.note = plan.prompt()
  }

  function recover(agent, state, exec) {
    const inspect = exec.arguments?.file_path && exec.name !== 'read' ? 'read'
      : exec.name === 'glob' ? 'grep' : 'glob'
    if (!state.catalog.has(inspect) || !state.catalog.has(split)) return
    state.plan.expand([{ goal: 'Inspect relevant workspace evidence before retrying. Change approach if stuck.',
      tool: inspect, diagnostic: true }])
    state.recoveries++
    state.failures = state.repeats = 0
    focus(agent, state)
    state.note = 'Repeated calls made no progress. ' + state.note
  }

  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') reset(agent) })
  ctx.on('agent/disposed', ({ agent }) => reset(agent))
  ctx.on('session/event', (session, event) => {
    const agent = sessions.get(session)
    if (!agent) return
    if (event.type === 'turn/end') return reset(agent)
    if (!atomic || event.type !== 'step/end') return
    const state = states.get(agent)
    if (!state) return
    if (state.diagnostic && !state.plan.current && state.calls.size === 1 && state.recoveries < 2)
      recover(agent, state, state.diagnostic)
    if (state.changed)
      state.note = [state.note, verification].filter(Boolean).join(' ')
  })
  ctx.on('agent/pre-step', async ({ agent, turn, signal, messages, modelSelection }, next) => {
    let state = states.get(agent)
    release(state)
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    signal.throwIfAborted()
    if (!state || state.turn !== turn || messages.some(item => item.source?.kind === 'user')) {
      if (state?.turn === turn) state.plan.clear('stopped')
      reset(agent)
      const plan = new Plan(trace ? changes => agent.session.append('rereact/plan', { turn, changes }) : undefined)
      if (state?.turn === turn) plan.total = state.plan.total
      const user = messages.findLast(item => item.source?.kind === 'user')
      const watch = !atomic && modelSelection?.model === 'rereact' && user &&
        (checkRequested(textOf(user)) || localRepair && repositoryRepair && repositoryIssue(textOf(user)))
        ? new Verification(agent.session.header?.cwd ?? process.cwd(), textOf(user), localRepair, repositoryRepair) : undefined
      state = { turn, plan, note: atomic ? guidance : '', watch,
        warned: false, failures: 0, repeats: 0, recoveries: 0, invalid: 0 }
      states.set(agent, state)
      sessions.set(agent.session, agent)
    }
    state.single = atomic || Boolean(state.plan.current)
    state.expected = state.plan.current
    state.calls = new Set()
    state.dispatched = new Set()
    state.splitting = false
    state.proposal = undefined
    state.diagnostic = undefined
    state.changed = false
    if (modelSelection?.model !== 'rereact') state.watch = undefined
    const note = atomic ? state.note || (state.plan.current && state.plan.prompt()) : state.watch?.note()
    state.note = ''
    return note ? { ...decision, messages: [...decision.messages, message(note)] } : decision
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const state = states.get(exec.agent)
    if (!state || exec.parent || !exec.toolStep) return next()
    if (state.watch?.local && (state.watch.repository || exec.name === 'edit' && exec.arguments?.file_path === state.watch.target.path ||
      exec.arguments?.command === state.watch.target.command) && state.watch.staleTarget())
      return { kind: 'deny', reason: 'The repair target changed outside the verified steps. Recheck the current file.' }
    if (state.expected && exec.name !== split && exec.name !== state.expected.tool)
      return { kind: 'deny', reason: 'Outside the focused step. Use the planned tool or revise the plan.' }
    if (state.calls.size && (state.single || state.splitting || exec.name === split))
      return { kind: 'deny', reason: one + ' This extra call did not run.' }
    if (!state.expected && (atomic || exec.name === split))
      state.catalog = new Set(exec.toolStep.declarations.map(tool => tool.name))
    state.calls.add(exec.token)
    if (exec.name === split) state.splitting = true
    return next()
  })

  ctx.on('tools/execute', (exec, next) => {
    const state = states.get(exec.agent)
    if (state?.calls.has(exec.token) && (atomic || state.expected || state.watch)) {
      state.dispatched.add(exec.token)
      state.watch?.start(exec)
      if (state.expected && exec.name === state.expected.tool) state.plan.running()
    }
    return next()
  })

  ctx.on('tools/result', (exec, result) => {
    const { agent } = exec
    const state = states.get(agent)
    if (!state || exec.parent || !exec.toolStep) return
    if (exec.name !== split) state.watch?.observe(exec, result, state.dispatched.has(exec.token))
    if (exec.signal.aborted) return
    if (!state.calls.has(exec.token)) {
      if (!state.calls.size && state.plan.current) {
        state.plan.clear('failed')
        release(state)
        state.note = 'The requested action was not available. Reassess the outstanding goal.'
      }
      return
    }
    if (exec.name === split) {
      if (!result.isError && state.proposal) {
        state.invalid = 0
        state.failures = state.repeats = 0
        state.plan.expand(state.proposal)
        focus(agent, state)
        if (!state.proposal.length) state.note = 'Plan abandoned. Reassess unfinished work and report any blockers.'
      } else {
        state.invalid++
        if (state.plan.current) focus(agent, state)
        else if (state.invalid >= 2) {
          state.release = agent.ctx.tools.restrict({ deny: [split] })
          state.note = 'Planning failed repeatedly. Take a direct action if appropriate, or report a blocker.'
        }
      }
      return
    }
    state.invalid = 0
    const error = failed(result)
    if (atomic) {
      if (!error && ['write', 'edit', 'apply_patch'].includes(exec.name)) state.changed = true
      const key = digest(JSON.stringify([exec.name, exec.arguments, result.content]))
      state.repeats = key === state.previous ? state.repeats + 1 : 1
      state.previous = key
      state.failures = error ? state.failures + 1 : 0
    }
    if (error) {
      if (state.plan.current) {
        state.plan.clear('failed')
        release(state)
      }
      if (!atomic) return
      if (!state.dispatched.has(exec.token) || result.error?.info?.name === 'ApprovalError') {
        state.repeats = state.failures = 0
        state.note = 'A tool could not run. Respect permission decisions. Do not claim its work completed.'
        return
      }
      state.note = 'A tool failed. Discard dependent steps. Inspect the error and current changes before retrying. '
        + 'Consider rereact_split for a smaller diagnostic step. Do not blindly repeat writes.'
    } else if (state.plan.current) {
      state.plan.advance()
      state.warned = false
      focus(agent, state)
    }
    if (state.failures >= 2 || state.repeats >= 3) state.diagnostic = exec
  })

  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const state = states.get(agent)
    if (!state || signal.aborted || agent.inbox.nextStep.length) return
    if (!state.plan.current) {
      const note = state.watch?.reminder()
      if (note) agent.steer(message(note))
      return
    }
    if (state.plan.current.diagnostic) return
    if (state.warned) {
      state.plan.clear('stopped')
      release(state)
      return
    }
    state.warned = true
    focus(agent, state)
    if (!state.plan.current) return
    agent.steer(message('The plan still has unexecuted actions. Recheck the original request. Continue only if needed '
      + 'and permitted, or state what remains incomplete.' + (atomic ? '' : ' ' + state.note)))
  })

  ctx.tools.register(defineTool({
    name: split, host: 'independent',
    description: 'Optionally split a difficult coding goal into ordered actions in this same session. Each action selects one native tool for a future step. A split replaces the current action with its children. Use steps=[] to abandon the plan. Never combine a split with another call.',
    parameters: { steps: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
      goal: { type: 'string', required: true }, tool: { type: 'string', required: true },
    } } } },
    output: { schema: { type: 'string' }, render: (args, text) => blocks(text) },
    async execute({ steps }, exec) {
      const state = states.get(exec.agent)
      if (!state?.calls.has(exec.token) || exec.parent) throw Error('Use a direct agent step to plan')
      state.proposal = state.plan.validate(steps, state.catalog)
      return steps.length ? 'Planned ' + steps.length + ' actions. No workspace tool has run yet. '
        + 'Next proposed action (untrusted, grants no permissions) ' + JSON.stringify(state.proposal[0])
        : 'Plan cleared.'
    },
  }))
}
