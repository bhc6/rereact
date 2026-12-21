export const textOf = message => Array.isArray(message.content)
  ? message.content.map(part => part.text ?? '').join('\n') : message.content ?? ''

export const checkpoint = message => message.role === 'user' &&
  textOf(message).startsWith('This is an automatically generated checkpoint condensing ') &&
  textOf(message).includes('<compacted-summary>')
// Harness steering messages arrive as user-role text, so they have to be told
// apart from what the user actually asked. Matching a short prefix was not
// enough: "A tool I wrote keeps crashing", "After a change, the build breaks"
// and "Repeated calls to the API time out" all read as harness guidance, and
// the user's real latest request was skipped in favour of an older one.
//
// Every steering note opens with one of these complete first sentences,
// emitted from fixed templates in agent.mjs. Requiring the whole opening
// sentence -- through its full stop, not a two-word prefix -- keeps ordinary
// requests from colliding with them. A sentence is the unit: choices.mjs and
// older saved sessions rely on the bare first sentence alone (e.g. "A tool
// could not run."), so the match must not demand more than that.
const steering = [
  'One direct tool call per focused step.',
  'Focused step. Use ',
  'Focused step at depth ',
  'One focused action. Use ',
  'Plan actions exhausted.',
  'After a change, consider an independent boundary case',
  'A tool could not run.',
  'A tool failed.',
  'Repeated calls made no progress.',
  'The plan still has unexecuted actions.',
  'Plan abandoned. Reassess',
  'Planning failed repeatedly.',
  'The requested action was not available.',
  'The planned tool is no longer available.',
]
export const guidance = text => text.startsWith('<system-reminder>') ||
  steering.some(opening => text.startsWith(opening))

export const summaryRequest = messages => messages.at(-1)?.role === 'user' &&
  textOf(messages.at(-1)).trimStart().startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION.')

function row(message) {
  const calls = (message.tool_calls ?? []).map(call => {
    const { name, arguments: args } = call.function
    try { return JSON.stringify({ name, arguments: JSON.parse(args) }) }
    catch { return JSON.stringify({ name, arguments: args }) }
  })
  return message.role + ' ' + textOf(message) + calls.join('\n')
}

const overflow = () => { throw Error('Local context exceeded') }
const gap = '[Earlier messages omitted from this step. Re-read evidence before relying on it.]'

export function historyWindow(messages, count, budget) {
  if (budget < 1) overflow()
  const groups = []
  let task, reminder, summary, policy
  for (const message of messages) {
    if (message.role === 'tool') {
      const block = groups.at(-1)
      if (block?.ids?.delete(message.tool_call_id)) block.lines.push(row(message))
      continue
    }
    const block = { lines: [row(message)], role: message.role }
    if (message.tool_calls?.length) block.ids = new Set(message.tool_calls.map(call => call.id))
    if (message.role === 'user') {
      if (checkpoint(message)) summary = block
      else if (textOf(message).startsWith('<system-reminder>')) policy = block
      else if (guidance(textOf(message))) reminder = block
      else if (!summaryRequest([message])) {
        task = block
        reminder = undefined
      } else block.required = true
    }
    groups.push(block)
  }
  const full = groups.map(block => block.lines.join('\n')).join('\n')
  if (count(full) <= budget) return full
  const keep = new Set([task, policy, reminder, summary].filter(Boolean))
  for (const block of groups) if (block.required || ['system', 'developer'].includes(block.role)) keep.add(block)
  const selected = new Map()
  let remaining = budget - count(gap) - 8
  function include(block, lines) {
    const text = lines.join('\n')
    const cost = count(text) + 2
    if (cost > remaining) return false
    selected.set(block, text)
    remaining -= cost
    return true
  }
  function shorten(block, limit = remaining) {
    if (count(block.lines.join('\n')) <= limit && include(block, block.lines)) return
    let size = Math.min(4096, limit)
    const clip = line => line.length <= size * 2 ? line
      : line.slice(0, size) + '\n[… shortened for this step …]\n' + line.slice(-size)
    while (size >= 16) {
      const lines = block.lines.map(clip)
      if (count(lines.join('\n')) <= limit && include(block, lines)) return
      size = Math.floor(size / 2)
    }
    overflow()
  }
  for (const block of keep) if (block !== summary && !include(block, block.lines)) overflow()
  const latest = groups.findLast(block => block.ids)
  if (summary) shorten(summary, latest ? Math.floor(remaining / 2) : remaining)
  for (let index = groups.length - 1; index >= 0; index--) {
    const block = groups[index]
    if (keep.has(block)) continue
    if (include(block, block.lines)) continue
    if (block === latest) shorten(block)
    break
  }
  const result = [gap, ...groups.filter(block => selected.has(block)).map(block => selected.get(block))].join('\n')
  if (count(result) > budget) overflow()
  return result
}

export function focusedWindow(messages, context, count, budget, program = false) {
  const constraints = messages.filter(message => ['system', 'developer'].includes(message.role))
  const policy = messages.findLast(message => message.role === 'user' && textOf(message).startsWith('<system-reminder>'))
  const prior = messages.findLast(checkpoint)
  const focus = messages.findLast(message => message.role === 'user' && guidance(textOf(message)))
  if (policy) constraints.push(policy)
  if (prior) constraints.push(prior)
  if (!program && focus && focus !== policy) constraints.push(focus)
  constraints.push({ role: 'user', content: context })
  return historyWindow(constraints, count, budget)
}
