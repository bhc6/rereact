import { parser } from '@lezer/python'

export const suiteCommand = 'python -m pytest -q --tb=short --color=no -rA'

export function wholeSuite(issue) {
  return /(?:^|[.!?。！？\n]\s*)(?:please\s+)?(?:fix|repair|resolve|correct|address)\s+(?:all|every)(?:\s+the)?\s+(?:failing\s+(?:pytest\s+)?tests?|(?:pytest\s+)?test failures?|tests? that fail)\b|(?:^|[。！？\n]\s*)(?:请)?(?:修复|解决|修好)(?:所有|全部)(?:失败的?测试|测试失败|失败用例)/i.test(issue.trim())
}

export function outcome(output) {
  const summary = output.split(/^=+ short test summary info =+\s*$/m)
  if (summary.length !== 2 || /(?:output truncated|output capped|timed out)/i.test(output)) return
  const passed = new Set()
  const failed = new Set()
  for (const line of summary[1].split('\n')) {
    if (/^(?:ERROR|SKIPPED|XFAIL|XPASS|RERUN)\b/.test(line)) return
    const match = /^(PASSED|FAILED) (.+?::[^\[\n]+?(?:\[.*\])?)(?: - .*|$)/.exec(line)
    if (!match) continue
    const id = match[2].trim()
    if (!id.includes('::') || passed.has(id) || failed.has(id)) return
    const group = match[1] === 'PASSED' ? passed : failed
    group.add(id)
  }
  const counts = [...summary[1].matchAll(/^((?:\d+ (?:failed|passed|warnings?)(?:, )?)+) in [\d.]+s\b/gm)]
  if (counts.length !== 1) return
  const totals = counts[0][1]
  if (!passed.size && !failed.size ||
      Number(totals.match(/(\d+) failed/)?.[1] ?? 0) !== failed.size ||
      Number(totals.match(/(\d+) passed/)?.[1] ?? 0) !== passed.size) return
  return { passed, failed, evidence: summary[0] }
}

function contains(set, subset) {
  return [...subset].every(name => set.has(name))
}

function comparable(before, after) {
  return after && before.passed.size + before.failed.size === after.passed.size + after.failed.size &&
    contains(after.passed, before.passed) && contains(before.failed, after.failed) &&
    [...before.failed].every(id => after.failed.has(id) || after.passed.has(id))
}

function parse(source) {
  const tree = parser.parse(source)
  let valid = true
  tree.iterate({ enter(node) { if (node.type.isError) valid = false } })
  if (valid) return tree.topNode
}

function calls(node, text) {
  const names = new Set()
  node.cursor().iterate(item => {
    if (['FunctionDefinition', 'ClassDefinition', 'LambdaExpression'].includes(item.name)) return false
    if (item.name !== 'CallExpression') return
    const callee = item.node.firstChild
    const name = callee.name === 'MemberExpression' ? callee.lastChild : callee
    if (['VariableName', 'PropertyName'].includes(name.name)) names.add(text.slice(name.from, name.to))
  })
  return [...names].filter(name => /^[a-zA-Z_]\w*$/.test(name))
}

export function functionInfo(source) {
  const indent = source.match(/^ */)[0]
  const text = source.split('\n').map(line => line.startsWith(indent) ? line.slice(indent.length) : line).join('\n')
  const head = parse(text)?.firstChild
  if (head?.name !== 'FunctionDefinition') return
  for (let sibling = head.nextSibling; sibling; sibling = sibling.nextSibling)
    if (sibling.name !== 'Comment') return
  const body = head.getChild('Body')
  const name = head.getChild('VariableName')
  if (!name || !body?.firstChild?.nextSibling) return
  return { name: text.slice(name.from, name.to), signature: text.slice(0, body.from + 1), calls: calls(body, text) }
}

function evidenceGroups(evidence, failed) {
  const groups = []
  const testFiles = new Set([...failed].map(id => id.split('::')[0].replaceAll('\\', '/')))
  for (const block of evidence.split(/^_{3,} .+ _{3,}\s*$/m)) {
    const frames = [...block.matchAll(/^(.+?\.py):\d+: in ([a-zA-Z_]\w*)\s*$/gm)]
      .filter(match => !match[2].startsWith('test_') && !testFiles.has(match[1].replaceAll('\\', '/')))
    const stack = frames.map(match => match[2])
    if (stack.length) groups.push(stack)
    for (const match of block.matchAll(/^ +assert\b.*(?:\n +[^\n]*)*/gm)) {
      const text = match[0].replace(/^ +/gm, '')
      const tree = parse(text)
      for (const statement of tree?.getChildren('AssertStatement') ?? []) {
        const names = calls(statement, text)
        if (names.length) groups.push([...stack, ...names])
      }
    }
  }
  return groups
}

const action = (functionName, params) => ({ calls: [{ functionName, params }] })
const incomplete = reason => ({ content: reason + ' The suite remains unverified.' })

function partners(before, after, pending) {
  if (pending.length >= 8 || after.evidence.length > 12000) return []
  const changed = pending.map(edit => functionInfo(edit.old_string))
  if (changed.some(item => !item)) return []
  const seed = changed[0].name
  const related = groups => groups.filter(group => group.includes(seed)).flat()
  const current = new Set(related(evidenceGroups(after.evidence, after.failed)))
  if (!current.size) return []
  const frontier = new Set(related(evidenceGroups(before.evidence, before.failed)).filter(name => current.has(name)))
  for (const [index, original] of changed.entries()) {
    if (!frontier.has(original.name)) return []
    const edited = functionInfo(pending[index].new_string)
    if (edited?.signature !== original.signature) return []
    for (const name of original.calls) if (edited.calls.includes(name)) frontier.add(name)
  }
  for (const item of changed) frontier.delete(item.name)
  return [...frontier].slice(0, 16)
}

const inverse = edit => action('edit', {
  file_path: edit.file_path, old_string: edit.new_string, new_string: edit.old_string,
})

function missingAssertions(report) {
  if (report.evidence.length > 12000) return []
  const frames = report.evidence.matchAll(/^([\w./\\-]+\.py):([1-9]\d*): in (\w+)\n( +assert\b[^\n]*)/gm)
  const missing = []
  for (const [frame, path, line, name, code] of frames) {
    const file = path.replaceAll('\\', '/')
    if (!/^(?:[\w-]+\/)*[\w-]+\.py$/.test(file) || !Number.isSafeInteger(Number(line)) ||
        ![...report.failed].some(id => id.replaceAll('\\', '/').startsWith(file + '::') &&
          id.split('::').at(-1).split('[')[0] === name) || parse(code.trim())) continue
    missing.push({ frame, code, input: { file_path: file, offset: Number(line), limit: 32 } })
  }
  return missing.slice(0, 8)
}

function completeAssertion(lines, code) {
  if (lines?.[0]?.trim() !== code.trim()) return
  const source = []
  for (const line of lines) {
    source.push(line.trimStart())
    const text = source.join('\n')
    if (text.length > 3000) return
    const statement = parse(text)?.firstChild
    if (statement?.name === 'AssertStatement' && !statement.nextSibling) return source.join('\n    ')
  }
}

export async function repairFailures(steps, shell, ready, locate, propose, readWindow) {
  const check = () => action(shell, { command: suiteCommand, description: 'Check all requested pytest failures and regressions' })
  if (!steps.length) return check()
  const last = steps.at(-1)
  if (last.name === shell ? !ready('failed') && !ready('passed') : !ready('active'))
    return incomplete('Missing host verification.')
  let current, restoring = false, initial, linked
  const pending = []
  const kept = []
  const attempted = new Set()
  const observations = new Set()
  let search, read
  for (const [index, step] of steps.entries()) {
    if (observations.has(index)) continue
    const latest = index === steps.length - 1
    if (step.name === shell) {
      if (step.input.command !== suiteCommand) return incomplete('Unexpected command.')
      const result = outcome(step.output)
      if (latest && result && ready('passed') !== !result.failed.size)
        return incomplete('Test report and host exit disagree.')
      if (readWindow && result && !restoring && (!current || comparable(current, result))) {
        let cursor = index + 1
        for (const { frame, code, input } of missingAssertions(result)) {
          const observation = steps[cursor]
          if (!observation) return action('read', input)
          if (observation.name !== 'read' || !Object.entries(input).every(([key, value]) => observation.input[key] === value))
            return incomplete('Unexpected assertion read.')
          observations.add(cursor++)
          const full = completeAssertion(readWindow(observation)?.lines, code)
          if (full) result.evidence = result.evidence.replace(frame, () => frame.slice(0, -code.length) + '    ' + full)
        }
      }
      if (!current) {
        if (!result) return incomplete('No complete pytest baseline.')
        initial = result.failed.size
      } else if (restoring) {
        if (pending.length || !comparable(current, result) || current.failed.size !== result.failed.size)
          return incomplete('Could not confirm restoration.')
        restoring = false
      } else if (!pending.length || steps[index - 1]?.name !== 'edit') {
        return incomplete('Unpaired verification.')
      } else if (comparable(current, result) && result.failed.size < current.failed.size) {
        kept.push(...pending.map(edit => edit.file_path))
        attempted.clear()
      } else {
        const names = comparable(current, result) ? partners(current, result, pending) : []
        if (!names.length) restoring = true
        else linked = { names, evidence: result.evidence }
        search = read = undefined
        continue
      }
      current = result
      pending.length = 0
      search = read = linked = undefined
    } else if (step.name === 'edit' && (restoring || linked && step.input.old_string === pending.at(-1).new_string)) {
      const lastEdit = pending.at(-1)
      if (!lastEdit || step.input.file_path !== lastEdit.file_path ||
          step.input.old_string !== lastEdit.new_string || step.input.new_string !== lastEdit.old_string)
        return incomplete('Unexpected restoration.')
      pending.pop()
      restoring = true
      linked = undefined
    } else if (restoring) {
      return incomplete('Interrupted restoration.')
    } else if (step.name === 'grep' && current && (!pending.length || linked)) {
      search = step
      read = undefined
    } else if (step.name === 'read' && search && (!pending.length || linked)) {
      read = step
      attempted.add(step.input.file_path + '#' + step.input.offset)
    } else if (step.name === 'edit' && read) {
      if (step.input.file_path !== read.input.file_path || pending.length && !linked)
        return incomplete('Unexpected edit.')
      pending.push(step.input)
      linked = undefined
    } else return incomplete('Unexpected tool history.')
  }
  if (restoring && pending.length) return inverse(pending.at(-1))
  if (last.name === 'edit') return check()
  if (!current) return incomplete('Missing baseline.')
  const status = initial + ' initial failures, ' + current.failed.size + ' remaining. ' +
    (kept.length ? 'Retained changes in ' + [...new Set(kept)].join(', ') + '. ' : 'No changes retained. ')
  if (!current.failed.size) return { content: status + current.passed.size + ' tests passed. ' + suiteCommand +
    ' exited with code 0. This checks the existing suite only. Individual function contracts may still need verification.' }
  const blocked = () => linked ? inverse(pending.at(-1)) :
    incomplete(status + 'Outstanding tests include ' + [...current.failed].slice(0, 5).join(', ') + '.')
  const evidence = linked?.evidence ?? current.evidence
  if (evidence.length > 12000) return blocked()
  const groups = evidenceGroups(evidence, current.failed)
  const symbols = linked?.names ?? [...new Set(groups.flat())].slice(0, 16)
  if (!symbols.length) return blocked()
  if (!search) return action('grep', { pattern: '^\\s*(?:async\\s+)?def\\s+(?:' + symbols.join('|') + ')\\s*\\(', include: '*.py' })
  const testFiles = new Set([...current.failed, ...current.passed].map(id => id.split('::')[0].replaceAll('\\', '/')))
  const sites = locate(search.output, symbols).filter(hit => symbols.includes(hit.name) && !testFiles.has(hit.path))
  const hits = sites.filter(hit => sites.filter(other => other.name === hit.name).length === 1)
  if (read) {
    const hit = hits.find(item => item.path === read.input.file_path && item.offset === read.input.offset)
    if (!hit) return incomplete('Unconfirmed source location.')
    const peers = new Set(groups.filter(group => group.includes(hit.name)).flat())
    peers.delete(hit.name)
    const change = await propose(read, evidence,
      steps.filter(step => step.name === 'edit' && step.input.file_path === read.input.file_path), [...peers])
    if (change) return change
  }
  const hit = hits.find(item => !attempted.has(item.path + '#' + item.offset))
  return hit ? action('read', { file_path: hit.path, offset: hit.offset, limit: 160 }) : blocked()
}
