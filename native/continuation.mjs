import { digest } from './policy.mjs'
import { textOf } from './window.mjs'
import { recoveryAllowed } from './recovery.mjs'

const hash = value => digest(JSON.stringify(value))
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort()
    .map(key => [key, canonical(value[key])])) : value
export const signature = (name, params) => hash([name, canonical(params)])
const roles = ['system', 'developer', 'user']
const binding = messages => hash(messages.map(message => roles.includes(message.role)
  ? [message.role, textOf(message)] : [message.role, textOf(message), message.tool_call_id,
    message.tool_calls?.map(call => [call.id, call.function?.name, call.function?.arguments])]))

export class Continuations {
  #entries = new Map()

  save(id, pending) {
    if (!pending || !id || Buffer.byteLength(JSON.stringify(pending)) > (pending.dialogue ? 4194304 : 65536)) return false
    for (const [key, value] of this.#entries) if (value.expires <= Date.now()) this.#entries.delete(key)
    if (this.#entries.size >= 64) this.#entries.delete(this.#entries.keys().next().value)
    this.#entries.set(id, { ...pending, expires: Date.now() + 300_000 })
    return true
  }

  take(messages) {
    const result = messages.at(-1)
    if (result?.role !== 'tool') return
    let start = messages.length - 1
    while (messages[start - 1]?.role === 'tool') start--
    const id = messages[start]?.tool_call_id
    const pending = this.#entries.get(id)
    if (!pending) return
    this.#entries.delete(id)
    if (pending.dialogue) {
      const turn = messages[start - 1]
      const calls = turn?.tool_calls
      if (pending.expires < Date.now() || turn?.role !== 'assistant' || !calls?.length ||
          calls.length !== messages.length - start || calls.length !== pending.actions.length ||
          new Set(calls.map(call => call.id)).size !== calls.length ||
          pending.context !== binding(messages.slice(0, start - 1))) return
      try {
        for (const [index, call] of calls.entries()) {
          if (!call.id || call.id !== messages[start + index].tool_call_id ||
              pending.actions[index] !== signature(call.function.name, JSON.parse(call.function.arguments))) return
        }
      } catch { return }
      return pending
    }
    const calls = messages.at(-2)?.tool_calls
    if (pending.expires < Date.now() || calls?.length !== 1 || calls[0].id !== result.tool_call_id ||
        messages.at(-2).role !== 'assistant' || pending.context !== binding(messages.slice(0, -2))) return
    try {
      const fn = calls[0].function
      if (pending.action !== signature(fn.name, JSON.parse(fn.arguments))) return
    } catch { return }
    return pending
  }
}

export function dialogueHandoff(request, answer, dialogue) {
  const pending = { context: binding(request.messages), actions: answer.calls.map(call => signature(call.functionName, call.params)),
    interface: hash([request.model, canonical(request.tools ?? [])]), dialogue }
  if (Buffer.byteLength(JSON.stringify(pending)) <= 4194304) return pending
}

export function resumeDialogue(request, pending) {
  if (pending?.dialogue && pending.interface === hash([request.model, canonical(request.tools ?? [])]))
    return pending.dialogue
}

export function handoff(request, task, answer, questions, round) {
  if (answer.truncated || answer.calls?.length !== 1 || !recoveryAllowed(task) || round >= 2) return
  const { functionName, params } = answer.calls[0]
  if (!request.tools?.some(tool => tool.function.name === functionName) ||
      !params || typeof params !== 'object' || Array.isArray(params)) return
  const action = signature(functionName, params)
  for (const item of task.history) {
    for (const call of item.tool_calls ?? []) {
      try {
        if (action === signature(call.function.name, JSON.parse(call.function.arguments))) return
      } catch { return }
    }
  }
  return { context: binding(request.messages), questions, action, round: round + 1 }
}

export function evidenceTools(tools = []) {
  return tools.filter(tool => tool.annotations?.readOnlyHint === undefined
    ? ['read', 'grep', 'glob'].includes(tool.function.name)
    : tool.annotations.readOnlyHint === true)
}

const reasons = new Set(['failed', 'unresolved', 'rejected', 'truncated'])

export function learnPairedPolicy(samples) {
  const seen = new Set(), outcomes = [], costs = new Map()
  const credits = new Map()
  for (const { id, split, reason, direct, recursive, oracle, diagnostic, rankOnly } of samples) {
    if (split !== 'development' || oracle || diagnostic || !/^[a-f0-9]{64}$/.test(id) || seen.has(id) ||
        ![direct, recursive].every(item => typeof item?.passed === 'boolean' &&
          Number.isSafeInteger(item.tokens) && item.tokens > 0))
      throw Error('Expected unique paired development outcomes')
    seen.add(id)
    if (rankOnly !== undefined && (rankOnly !== true || reason !== undefined ||
        !direct.features?.length || !recursive.features?.length)) throw Error('Expected ranking features only')
    for (const outcome of [direct, recursive]) {
      if (!outcome.features) continue
      if (!Array.isArray(outcome.features) || outcome.features.some(key =>
        !/^(?:action:(?:read|glob|grep)|evidence:(?:recent|earlier)|candidate:(?:shorter|longer|same))$/.test(key)))
        throw Error('Expected generic trajectory features')
      for (const key of new Set(outcome.features)) {
        const stats = credits.get(key) ?? { successes: 0, count: 0 }
        stats.successes += Number(outcome.passed)
        stats.count++
        credits.set(key, stats)
      }
    }
    if (rankOnly) continue
    outcomes.push({ reason, passed: direct.passed, recursive: false },
      { reason, passed: recursive.passed, recursive: true })
    const cost = costs.get(reason) ?? { count: 0, direct: 0, recursive: 0, identical: true }
    cost.count++
    cost.direct += direct.tokens
    cost.recursive += recursive.tokens
    cost.identical &&= direct.passed === recursive.passed
    costs.set(reason, cost)
  }
  const policy = { ...learnPolicy(outcomes) }
  for (const [reason, cost] of costs) {
    if (cost.count >= 8 && cost.identical && cost.recursive >= 1.5 * cost.direct) policy[reason] = 0
  }
  const ranks = Object.fromEntries([...credits].filter(([, stats]) => stats.count >= 8)
    .map(([key, stats]) => [key, (1 + stats.successes) / (2 + stats.count)]))
  if (Object.keys(ranks).length) policy.ranks = Object.freeze(ranks)
  return Object.freeze(policy)
}

export function rankByPolicy(items, policy, feature) {
  if (!policy?.ranks) return items
  const score = item => policy.ranks[feature(item)] ?? 0.5
  return [...items].sort((first, second) => score(second) - score(first))
}

export function learnPolicy(samples) {
  if (!Array.isArray(samples)) throw Error('Expected labeled recovery outcomes')
  if (samples.some(item => item?.direct || item?.split || item?.id)) return learnPairedPolicy(samples)
  const totals = new Map()
  for (const sample of samples) {
    const { reason, passed, recursive } = sample
    if (!reasons.has(reason) || typeof passed !== 'boolean' || typeof recursive !== 'boolean')
      throw Error('Expected labeled recovery outcomes')
    const group = totals.get(reason) ?? [[0, 0], [0, 0]]
    group[Number(recursive)][Number(passed)]++
    totals.set(reason, group)
  }
  const policy = {}
  for (const [reason, group] of totals) {
    if (group.some(([fail, pass]) => fail + pass < 8)) continue
    const [direct, recursive] = group.map(([fail, pass]) => (pass + 1) / (fail + pass + 2))
    if (Math.abs(recursive - direct) + Number.EPSILON >= 0.1) policy[reason] = recursive > direct ? 2 : 0
  }
  return Object.freeze(policy)
}

export function recoveryReason(task, answer) {
  if (!recoveryAllowed(task) || answer?.truncated || answer?.calls?.length) return
  const content = answer?.content?.trim()
  const last = task.history.findLast(message => message.role === 'tool')
  if (last && (last.isError || /^(?:Error:|No (?:matches|files|results) found\b)/i.test(textOf(last).trim()))) return 'failed'
  if (/^(?:unknown\b|unresolved\b|blocked\b|I (?:cannot|can't|could not|don't know)\b|无法|不知道|未解决)/i.test(content)) return 'unresolved'
}

export function recoveryState(task, tools, reason, budget, prior) {
  const actions = new Map(), observations = new Map()
  for (const message of task.history) {
    for (const call of message.tool_calls ?? []) actions.set(call.id, call.function?.name)
    if (message.role !== 'tool') continue
    const action = actions.get(message.tool_call_id)
    const content = textOf(message).trim()
    const failed = Boolean(message.isError || message.error || /^(?:Error:|No (?:matches|files|results) found\b|File not found)/i.test(content))
    observations.set(digest(content), { action, failed, source: hash(message) })
  }
  const entries = [...observations.values()]
  const last = entries.at(-1)
  const missingEdit = tools?.some(tool => tool.function.name === 'edit') &&
    /^(?:please\s+)?(?:fix|modify|edit|update|resolve|repair|修复|修改|解决)/i.test(task.goal.trim()) &&
    !/\b(?:explain|without|never|read.only|dry.run|do not|don't|only|suggest)\b|不要|只读|建议/i.test(task.goal) &&
    ![...actions.values()].includes('edit')
  const need = reason === 'rejected' ? 'correct rejected replacement' :
    missingEdit ? entries.some(item => item.action === 'read' && !item.failed)
      ? 'identify a supported edit' : 'locate source before an edit' :
      reason === 'truncated' ? 'complete the interrupted answer' : 'support the requested answer'
  return { goal: digest(task.goal), need, missingEdit, budget, reason, last: last?.action,
    observations: entries.map(item => item.source), parent: prior?.goal }
}

export function questionsFor(state) {
  const gap = state.need + '. '
  const first = state.reason === 'rejected' ? 'Identify the assumption contradicted by the failing check.' :
    state.last === 'read' ? 'Identify the exact supporting source span or a missing dependency.' :
      'Identify a specific uninspected source or missing fact that could settle the request.'
  const second = state.last === 'read' ? 'Look for contradictory evidence via a different reference or search.' :
    'Check an alternative hypothesis using a distinct observation. Do not repeat a failed lookup.'
  return [gap + first, gap + second]
}
