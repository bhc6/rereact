export function composeAnswer(parts, current) {
  const byId = new Map()
  const children = new Map()
  const versions = new Map()
  const rejected = new Map()
  for (const part of parts) {
    const { id, parent = null, sources, text } = part
    if (!id || byId.has(id)) throw Error('Each section needs a unique ID')
    byId.set(id, part)
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(id)
    if (!part.admitted || !text?.trim() || !sources?.length) {
      rejected.set(id, 'incomplete')
      continue
    }
    if (sources.some(source => !source.path || !source.version || !current(source))) {
      rejected.set(id, 'stale')
      continue
    }
    for (const { path, version } of sources) {
      if (!versions.has(path)) versions.set(path, new Set())
      versions.get(path).add(version)
    }
  }

  const sections = []
  const issues = []
  const seen = new Set()
  function visit(parent, prefix, blocked) {
    for (const [index, id] of (children.get(parent) ?? []).entries()) {
      seen.add(id)
      const { title, text, sources } = byId.get(id)
      const number = prefix + (index + 1)
      const reason = rejected.get(id) || (blocked && 'unavailable-parent') ||
        (sources.some(source => versions.get(source.path).size > 1) && 'conflicting-versions')
      if (reason) issues.push({ id, number, reason })
      else sections.push({ id, number, title, text, sources })
      visit(id, number + '.', Boolean(reason))
    }
  }
  visit(null, '', false)
  for (const id of byId.keys()) if (!seen.has(id)) issues.push({ id, reason: 'unreachable' })
  return { sections, issues }
}

export function renderAnswer({ sections, issues }) {
  const lines = sections.map(({ number, title, text, sources }) => {
    const citations = sources.map(source => source.path + ' @ ' + source.version.slice(0, 12))
    return number + '  ' + title + '\n\n' + text + '\n\n' + citations.join(' · ')
  })
  if (issues.length) lines.push('Omitted sections\n' + issues.map(item =>
    (item.number ?? item.id) + '  ' + item.reason).join('\n'))
  return lines.join('\n\n')
}

export async function generateSections(request, infer, signal, count, digest) {
  const last = request.messages.at(-1)
  const blocks = last?.content
  if (request.tools?.length || last?.role !== 'user' || !Array.isArray(blocks) ||
      blocks.length < 3 || blocks.length > 17 ||
      blocks.some(item => item?.type !== 'text' || typeof item.text !== 'string' || !item.text.trim()))
    throw Error('Expected an instruction and 2-16 independent text parts without tools')
  const [instruction, ...inputs] = blocks
  const common = request.messages.slice(0, -1)
  const limit = request.max_completion_tokens ?? request.max_tokens ?? Infinity
  const parts = []
  let remaining = limit
  let truncated = false
  for (const [index, block] of inputs.entries()) {
    signal.throwIfAborted()
    if (remaining <= 0) {
      truncated = true
      break
    }
    const answer = await infer({
      model: request.model, max_tokens: Math.min(768, remaining),
      messages: [...common, { role: 'user', content: [instruction, block] }],
    }, signal)
    signal.throwIfAborted()
    if (answer.calls?.length || !answer.content?.trim()) throw Error('Incomplete section')
    const id = String(index + 1)
    const text = answer.content.trim()
    parts.push({ id, title: id, text, admitted: true, sources: [{ path: id, version: digest(block.text) }] })
    remaining -= count(text + '\n\n')
    if (answer.truncated) {
      truncated = true
      break
    }
  }
  const result = composeAnswer(parts, source => digest(inputs[Number(source.path) - 1].text) === source.version)
  if (result.issues.length) throw Error('Incomplete section')
  const content = result.sections.map(item => item.text).join('\n\n')
  return { content, truncated }
}
