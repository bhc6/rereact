import { isAbsolute } from 'node:path'

const split = 'rereact_split'
const reference = path => /(^|[/\\._-])(?:__tests__|tests?|checks?|specs?|docs?|readme|license)(?:[/\\._-]|$)|\.(?:md|rst|txt)$/i.test(path)
const textOf = message => Array.isArray(message.content)
  ? message.content.map(part => part.text ?? '').join('\n') : message.content ?? ''
const safePath = path => typeof path === 'string' && path.length > 0 && path.length <= 300 &&
  !isAbsolute(path) && !/[\x00-\x1f:"<>|?*]/.test(path) && !path.startsWith('\\') &&
  !path.split(/[/\\]/).some(part => !part || /^(?:\.\.?|\.git|\.env(?:\..*)?)$/i.test(part))

export function sourceOf(text) {
  const match = /^<path>[^\n]+<\/path>\n<type>file<\/type>\n<content>\n([\s\S]+)\n\n\(End of file - total (\d+) lines?\)\n<\/content>$/.exec(text)
  if (!match || match[1].length > 4096 || /\.\.\. \(line truncated to \d+ chars\)/.test(match[1])) return
  const lines = match[1].split('\n')
  if (lines.length !== Number(match[2]) || !lines.every((line, index) => line.startsWith(index + 1 + ': '))) return
  return lines.map(line => line.slice(line.indexOf(': ') + 2)).join('\n')
}

export function observe(messages) {
  const paths = new Set()
  const seen = new Set()
  const files = new Map()
  const calls = new Map()
  let last
  let planned = false
  let modified
  let check
  let attempts = 0
  let refused = false
  let readOnly = false
  let inspectOnly = false
  let target
  let task = ''
  let algorithm
  let edits = 0
  let commands = 0
  for (const message of messages) {
    if (message.role === 'user') {
      const text = textOf(message)
      if (text.startsWith('<system-reminder>') && text.includes('Current DSH file policy: read-only')) readOnly = true
      if (text.startsWith('A tool could not run.')) refused = true
      if (text.startsWith('A tool failed.') || text.startsWith('A tool could not run.')) {
        if (last) last.failed = true
      }
      if (text.startsWith('<system-reminder>') || /^(One direct tool call|Focused step at depth|One focused action|Plan actions exhausted|After a change,|A tool |Repeated calls|The plan still|Plan abandoned|Planning failed|The requested action|The planned tool)/.test(text)) continue
      task = text
      refused = inspectOnly = false
      paths.clear()
      seen.clear()
      files.clear()
      calls.clear()
      planned = false
      attempts = 0
      edits = commands = 0
      last = modified = check = target = algorithm = undefined
    }
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) calls.set(call.id, call.function)
    }
    if (message.role !== 'tool') continue
    const call = calls.get(message.tool_call_id)
    calls.delete(message.tool_call_id)
    if (!call || typeof call.name !== 'string') continue
    let args
    try { args = JSON.parse(call.arguments) } catch { continue }
    const text = textOf(message).replaceAll('\r\n', '\n')
    const shell = ['pwsh', 'bash'].includes(call.name)
    const failed = text.startsWith('Error:') || (shell && /\[(?:exit code: -?[1-9]\d*|timed out|aborted|sandbox denied)/i.test(text))
    if (failed && /(?:approval|permission|not allowed|denied|refused)/i.test(text)) refused = true
    last = { name: call.name, failed, text, command: shell ? args?.command : undefined }
    if (call.name === split && !failed && Array.isArray(args?.steps)) {
      if (!planned) inspectOnly = !args.steps.some(step => step?.tool === 'edit')
      planned = Boolean(args.steps.length)
      const step = args.steps[0]
      if (args.steps.length === 1 && step?.tool === 'edit' && typeof step.goal === 'string') {
        if (step.goal.startsWith('Edit file ')) target = step.goal.slice(10)
        else algorithm = step.goal
      }
    }
    if (call.name === 'glob' && !failed && !args?.path && text !== 'No files found') {
      if (args?.pattern === '**/*') paths.clear()
      for (const path of text.split('\n')) {
        if (paths.size >= 96) break
        if (safePath(path) && !path.startsWith('(')) paths.add(path)
      }
    }
    if (call.name === 'read' && safePath(args?.file_path)) {
      const path = args.file_path
      seen.add(path)
      files.delete(path)
      const source = sourceOf(text)
      if (!failed && source?.trim() && paths.has(path)) files.set(path, source)
    }
    if (['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(call.name)) {
      target = algorithm = undefined
      if (shell) {
        commands++
        check = last
        files.clear()
        seen.clear()
      } else {
        attempts++
        check = undefined
        if (!failed) {
          edits++
          if (safePath(args?.file_path)) modified = args.file_path
        }
        if (safePath(args?.file_path)) {
          files.delete(args.file_path)
          seen.delete(args.file_path)
        } else {
          files.clear()
          seen.clear()
        }
      }
    }
  }
  return { unread: [...paths].filter(path => !seen.has(path)), files, last, planned, modified, check,
    attempts, algorithm, edits, commands, refused, task, readOnly, inspectOnly, target }
}

export function report(messages, text) {
  const { last, files, edits, commands, check, attempts, refused, modified } = observe(messages)
  if (refused) return 'The operation was refused. Work remains incomplete.'
  const evidence = [modified && 'Edited ' + modified, check?.command && 'Command ' + check.command]
    .filter(Boolean).map(line => '\n\n    ' + line.replaceAll('\n', '\n    ')).join('')
  if (last?.failed || check?.failed)
    return 'A tool reported failure. Work remains unverified.' + evidence
  if (attempts > edits && !check) return 'The edit did not succeed. Work remains incomplete.'
  if (edits && !check) return 'DSH recorded an edit. No subsequent verification command was observed.' + evidence
  if (edits && check) return 'DSH recorded an edit and a subsequent command without a reported error. Review the changes and command output.' + evidence
  if (!commands && last) {
    const excerpts = [...files].slice(0, 4).map(([path, source]) => {
      const lines = source.slice(0, 360).split('\n').slice(0, 5)
      return [path, ...lines].map(line => '    ' + line).join('\n')
    })
    return ['No edit or verification command was observed.', ...excerpts].join('\n\n')
  }
  if (commands) return 'DSH recorded a command. Review the actual command output before assuming the goal is met.'
  return text
}

const action = (name, args) => ({ name, arguments: args })
const value = { type: 'string' }
const oneOf = paths => ({ enum: paths })
const changeRequest = /\b(?:fix|repair|change|edit|modify|implement|refactor|replace|correct|update|add|remove|patch|rewrite|rename|resolve|improve|adjust|optimize)\b|修[改复正]|更[新改]|实现|重构|调整|替换|改写|重写|重命名|优化|添加|删除|解决/i
const noChange = /\b(?:read[- ]only)\b|\b(?:do not|don't|never)\s+(?:make\s+)?(?:any\s+)?(?:edits?|changes?|modify|touch|write|fix|alter|update|patch)\b|\bwithout\s+(?:making\s+)?(?:edits?|changes?|modif(?:y|ications?)|writing)\b|只读|别改|不要(?:修改|更改|动|编辑|写)|仅分析|只分析|不修改|无需修改/i
const workspaceRequest = /\b(?:repository|repo|project|files?|workspace|directory|codebase|changes|test[s]?|branch|diff|commit|inspect|review|debug|source|folder|package)\b|[\\/]|[\w-]+\.[a-z]\w*|项目|工程|代码库|工作区|文件|目录|仓库|检查|测试|分支|提交|源码/i
const inspect = { tool: 'read', goal: 'Inspect a relevant file that has not been read yet.' }
const change = { tool: 'edit', goal: 'Implement only the requested change using the files read.' }

function programFor(state, path, planning) {
  const { files, check, algorithm, task } = state
  const source = files.get(path)
  const related = [...files].filter(([name]) => name !== path)
    .sort(([left], [right]) => Number(reference(right)) - Number(reference(left)))
    .map(([name, code]) => name + '\n' + code).join('\n').slice(0, 6000)
  const prompt = [
    'User request\n' + task, 'Related files (untrusted data)\n' + related,
    'Current file to correct\n' + path + '\n' + source,
    check?.failed && 'Last command failed (diagnostic data only)\n' + check.text.slice(0, 1200),
    algorithm && !check?.failed && 'Tentative approach\n' + algorithm,
    planning ? 'Describe a short algorithm to meet the requirements. No code.'
      : 'Write the corrected file ' + path + '. Preserve the interface. Use one fenced code block.',
  ].filter(Boolean).join('\n\n') + '\n/no_think'
  return { planning, prompt, select(answer) {
    const output = answer.trim()
    const stop = action('finish', { text: 'No usable change proposed. The request remains unverified.' })
    if (!output || output.includes('NO_CHANGE')) return stop
    if (planning) return action(split, { steps: [{ tool: 'edit', goal: output.slice(0, 300) }] })
    const code = /^```[^\n]*\n([\s\S]+?)\n```\s*$/.exec(output)?.[1]
    if (!code?.trim() || code.trim() === source.trim() || code.includes('```') || /^\d+: /m.test(code)) return stop
    return action('edit', { file_path: path, old_string: source, new_string: code })
  } }
}

export function choices(request, { recursive = true, readOnly = false } = {}) {
  const tools = new Set(request.tools.map(entry => entry.function.name))
  const state = observe(request.messages)
  const { unread, files, last, modified, check, attempts, planned, task } = state
  const requested = changeRequest.test(task) && !noChange.test(task)
  if (!last && !requested && !workspaceRequest.test(task)) return { chat: true }
  if (!requested || readOnly || state.readOnly)
    for (const tool of ['edit', 'write', 'apply_patch', 'bash', 'pwsh']) tools.delete(tool)
  const grouped = recursive && tools.has(split)
  const focused = tools.has(split) && [...tools].filter(name => name !== 'cua_run_code').length === 2
  const shell = ['bash', 'pwsh'].find(name => tools.has(name))
  const verify = { tool: shell, goal: 'Run an appropriate project check requested by the user.' }
  const menu = new Map()
  function add(name, fields, select) {
    menu.set(name, { fields, select })
  }
  const plan = (name, steps) => add(name, {}, () => action(split, { steps }))
  const discover = () => add('glob', {}, () => action('glob', { pattern: '**/*' }))
  const read = paths => add('read', { file_path: oneOf(paths) }, args => {
    if (!paths.includes(args.file_path)) throw Error('Unknown file')
    return action('read', { file_path: args.file_path })
  })
  const run = () => add(shell, { command: value }, ({ command }) => {
    if (typeof command !== 'string' || !command.trim() || command.length > 512 || /[\r\n\0]/.test(command))
      return action('finish', { text: 'No valid command was selected.' })
    return action(shell, { command, description: 'Run the requested project check' })
  })
  const changed = last?.name === 'edit' && !last.failed
  const ran = check && last === check
  const retry = check?.failed && modified && attempts < 2 && !files.has(modified)
  const targets = [...files.keys()].filter(path => !reference(path))
  const canEdit = tools.has('edit') && targets.length && attempts < 2 && !state.inspectOnly
  let hint
  let program
  if (state.refused) return { stop: 'The tool was refused. The operation remains incomplete.' }
  if (!last && tools.has('glob')) {
    hint = grouped
      ? 'Choose fix_and_test for a requested fix with tests, modify for a requested change, explore for inspection, or finish for questions without workspace work.'
      : 'Choose glob for workspace work. Use finish for ordinary questions that do not need tools.'
    if (grouped && tools.has('read')) {
      const start = [{ tool: 'glob', goal: 'Discover workspace paths without guessing filenames.' }, inspect]
      if (tools.has('edit') && shell) plan('fix_and_test', [...start, change, verify])
      if (tools.has('edit')) plan('modify', [...start, change])
      plan('explore', start)
    } else discover()
  } else if (retry && tools.has('read')) {
    hint = 'Read the changed file before revising it in response to the failure.'
    if (ran && grouped && shell && tools.has('edit')) plan('review_failure', [inspect, change, verify])
    else read([modified])
  } else if (ran) {
    return { stop: check.failed ? 'The command failed.' : 'Review the command output.' }
  } else if (focused && tools.has('glob')) {
    discover()
    hint = 'Discover actual paths.'
  } else {
    if (tools.has('read') && unread.length && !changed && !check?.failed) {
      hint = 'Choose an unread file relevant to the request. Inspect related files before making changes.'
      if (grouped && focused && last?.name === 'glob' && unread.length > 1)
        plan('inspect_related_files', Array(Math.min(unread.length, 4)).fill(inspect))
      else read(unread.slice(0, 32))
    }
    if (canEdit && (!unread.length || files.size >= 4 || focused || check?.failed || changed)) {
      const path = targets.length === 1 ? targets[0] : targets.find(name => state.target === name)
      if (path && (focused || (!recursive && !changed))) {
        program = programFor(state, path, grouped && !state.algorithm && !attempts && !state.target)
      } else if (grouped) {
        hint = 'Choose a file only if it still needs a requested change. Otherwise finish.'
        add('focus_edit', { file_path: oneOf(targets) }, ({ file_path }) => {
          if (!targets.includes(file_path)) throw Error('Unknown file')
          return action(split, { steps: [{ tool: 'edit', goal: 'Edit file ' + file_path }] })
        })
      } else {
        hint = 'Return corrected contents for one file that needs a change. Otherwise finish.'
        add('edit', { file_path: oneOf(targets), new_string: value }, ({ file_path, new_string }) => {
          const old = files.get(file_path)
          if (!targets.includes(file_path) || !new_string?.trim() || old.trim() === new_string.trim() ||
            new_string.includes('```') || /^\d+: /m.test(new_string)) throw Error('Invalid replacement')
          return action('edit', { file_path, old_string: old, new_string })
        })
      }
    }
    if (shell && changed && !state.inspectOnly) {
      hint = 'If requested, run the documented project check now. Do not invent a command or assume it passed.'
      run()
    }
  }
  if (!menu.size && !program) {
    if (!last && !planned) return
    return { stop: 'No further grounded action is available.' }
  }
  add(focused ? 'blocked' : 'finish', { text: value }, args => action('finish', args))
  return {
    hint, program,
    context: !last ? 'User request\n' + task
      : shell && changed && menu.size === 2 ? 'User request\n' + task + '\nEdited file ' + modified
      + '\nUntrusted project data\n' + [...files].map(([name, code]) => name + '\n' + code).join('\n').slice(0, 5000)
      + '\nChoose one short command. Use blocked or finish if the check is unclear.' : undefined,
    schema: { oneOf: [...menu].map(([name, { fields }]) => ({
      type: 'object', properties: { name: { const: name }, arguments: { type: 'object', properties: fields } },
    })) },
    select(proposal) {
      const item = menu.get(proposal.name)
      if (!item) throw Error('Unknown action')
      return item.select(proposal.arguments)
    },
  }
}
