import { isAbsolute } from 'node:path'
import { digest } from './policy.mjs'
import { checkpoint, guidance, textOf } from './window.mjs'

const split = 'rereact_split'
const resumeRequest = /^(?:please\s+)?(?:continue|resume|keep going|go ahead|proceed|try again|继续(?:上次的任务|下一步|执行|处理|吧)?|接着做|重试)[.!。！\s]*$/i
const documentPath = path => /(?:\.(?:md|rst|txt)|(?:^|[/\\])readme)$/i.test(path)
const reference = path => /(^|[/\\._-])(?:__tests__|tests?|checks?|specs?|docs?|readme|license)(?:[/\\._-]|$)|\.(?:md|rst|txt)$/i.test(path)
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

function repeatedCycle(history) {
  for (let size = 1; size * 3 <= history.length; size++) {
    const tail = history.slice(-size)
    if (tail.every((entry, index) => entry === history.at(index - size * 2)
      && entry === history.at(index - size * 3))) return true
  }
  return false
}

export function observe(messages) {
  const paths = new Set()
  const seen = new Set()
  const files = new Map()
  const references = new Map()
  const calls = new Map()
  const recent = []
  let last
  let planned = false
  let modified
  let check
  let previousCommand
  let attempts = 0
  let refused = false
  let readOnly = false
  let inspectOnly = false
  let target
  let task = ''
  let algorithm
  let edits = 0
  let commands = 0
  let stalled = false
  let previousFailure, repeatedFailures = 0
  for (const message of messages) {
    if (message.role === 'user') {
      const text = textOf(message)
      if (text.startsWith('<system-reminder>') && text.includes('Current DSH file policy:'))
        readOnly = text.includes('Current DSH file policy: read-only')
      if (text.startsWith('A tool could not run.')) refused = true
      if (text.startsWith('A tool failed.') || text.startsWith('A tool could not run.')) {
        if (last) last.failed = true
      }
      if (text.startsWith('Active request after compaction (do not replay actions):\n')) {
        if (!task) task = text.slice(text.indexOf('\n') + 1)
        continue
      }
      if (guidance(text)) continue
      const resume = resumeRequest.test(text)
      task = checkpoint(message) ? '' : resume && task ? task + '\n' + text : text
      if (!checkpoint(message) && !resume) refused = false
      inspectOnly = false
      paths.clear()
      seen.clear()
      files.clear()
      references.clear()
      recent.length = 0
      stalled = false
      previousFailure = undefined
      repeatedFailures = 0
      calls.clear()
      planned = false
      attempts = 0
      edits = commands = 0
      last = modified = check = target = algorithm = previousCommand = undefined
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
    if (call.name !== split || failed) {
      recent.push(digest(JSON.stringify([call.name, args, text])))
      if (recent.length > 24) recent.shift()
      stalled ||= repeatedCycle(recent)
    }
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
      references.delete(path)
      const source = sourceOf(text)
      if (!failed && source?.trim() && paths.has(path)) {
        files.set(path, source)
        if (reference(path)) references.set(path, source)
      }
    }
    if (['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(call.name)) {
      target = algorithm = undefined
      if (shell) {
        commands++
        check = last
        if (!failed || (last.command !== previousCommand && !commandChoices(files, task).includes(last.command)))
          previousCommand = undefined
        else previousCommand = last.command
        const failure = failed && digest(JSON.stringify([args?.command, text]))
        repeatedFailures = failure && failure === previousFailure ? repeatedFailures + 1 : 1
        previousFailure = failure
        stalled ||= repeatedFailures >= 3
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
          references.delete(args.file_path)
          seen.delete(args.file_path)
        } else {
          files.clear()
          references.clear()
          seen.clear()
        }
      }
    }
  }
  return { unread: [...paths].filter(path => !seen.has(path)), files, last, planned, modified, check,
    attempts, algorithm, edits, commands, refused, task, readOnly, inspectOnly, target, stalled, references, previousCommand }
}

export function report(messages, text) {
  const { last, files, edits, commands, check, attempts, refused, modified, stalled, task } = observe(messages)
  if (refused) return 'The operation was refused. Work remains incomplete.'
  const evidence = [modified && 'Edited ' + modified, check?.command && 'Command ' + check.command]
    .filter(Boolean).map(line => '\n\n    ' + line.replaceAll('\n', '\n    ')).join('')
  if (stalled) return 'Stopped after repeated actions produced the same result. Work remains incomplete.' + evidence
  if (!last || (!edits && !attempts && !last.failed && !check?.failed &&
    (!changeRequest.test(task) || noChange.test(task)))) return text
  if (last?.failed || check?.failed)
    return 'A tool reported failure. Work remains unverified.' + evidence
  if (attempts > edits && !check) return 'The edit did not succeed. Work remains incomplete.'
  if (edits && !check) return 'DSH recorded an edit. No subsequent verification command was observed.' + evidence
  if (edits && check) return 'DSH recorded an edit and a subsequent command without a reported error.' + evidence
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
const changeRequest = /\b(?:fix|repair|change|edit|modify|implement|refactor|replace|correct|update|add|remove|patch|rewrite|rename|resolve|improve|adjust|optimize|create|write)\b|修[改复正]|更[新改]|实现|重构|调整|替换|改写|重写|重命名|优化|添加|删除|解决|创建|新建|写入/i
const noChange = /\b(?:read[- ]only)\b|\b(?:do not|don't|never)\s+(?:make\s+)?(?:any\s+)?(?:edits?|changes?|modify|touch|write|fix|alter|update|patch)\b|\bwithout\s+(?:making\s+)?(?:edits?|changes?|modif(?:y|ications?)|writing)\b|只读|别改|不要(?:修改|更改|动|编辑|写)|仅分析|只分析|不修改|无需修改/i
const workspaceRequest = /\b(?:repository|repo|project|files?|workspace|directory|codebase|changes|test[s]?|branch|diff|commit|inspect|review|debug|source|folder|package)\b|[\\/]|[\w-]+\.[a-z]\w*|项目|工程|代码库|工作区|文件|目录|仓库|检查|测试|分支|提交|源码/i
const inspect = { tool: 'read', goal: 'Inspect a relevant file that has not been read yet.' }
const change = { tool: 'edit', goal: 'Implement only the requested change using the files read.' }
const wantsCheck = /\b(?:run|execute|check|verify|test|tests|build|lint)\b|运行|执行|验证|测试|构建/i
const writeTools = new Set(['edit', 'write', 'apply_patch'])
const shells = new Set(['bash', 'pwsh'])

function commandChoices(files, task) {
  const commands = new Set()
  for (const text of [task, ...files.values()]) {
    for (const match of text.matchAll(/\b(node|python3?|bun|deno run) ([\w./-]+\.(?:[cm]?js|py|ts))(?=[\s.,;'\x60]|$)/g)) {
      if (!match[2].startsWith('-') && safePath(match[2]) && files.has(match[2])) commands.add(match[0])
    }
  }
  return [...commands]
}

export function toolMenu(request, allowed, compact = false) {
  const entries = request.tools.map(entry => entry.function).filter(tool => allowed.has(tool.name))
  const byName = new Map(entries.map(tool => [tool.name, tool]))
  const actions = entries.map(tool => {
    const required = tool.parameters?.required ?? []
    const fields = tool.parameters?.properties ?? {}
    const properties = Object.fromEntries(required.map(name => {
      const field = fields[name] ?? value
      return [name, compact ? { type: typeof field.type === 'string' ? field.type : 'string' } : field]
    }))
    const args = { type: 'object', properties,
      additionalProperties: Boolean(tool.parameters?.additionalProperties) || Object.keys(fields).length > required.length }
    return { type: 'object', properties: { name: { const: tool.name }, arguments: args } }
  })
  actions.push({ type: 'object', properties: { name: { const: 'finish' },
    arguments: { type: 'object', properties: { text: value } } } })
  return {
    schema: { oneOf: actions },
    hint: 'Continue with a tool or finish with an answer grounded in the observed results. '
      + JSON.stringify(compact ? entries.map(tool => [tool.name, tool.description?.slice(0, 90)]) : entries),
    compact: !compact && (() => toolMenu(request, allowed, true)),
    select(proposal) {
      if (proposal.name !== 'finish' && !byName.has(proposal.name)) throw Error('Unknown action')
      const args = proposal.arguments
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          (byName.get(proposal.name)?.parameters?.required ?? []).some(name => !Object.hasOwn(args, name)))
        throw Error('Missing tool arguments')
      return action(proposal.name, proposal.arguments)
    },
  }
}

function interfaceOf(source) {
  const match = /^((?:(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+[\w$]+|(?:module\.)?exports(?:\.[\w$]+)?)\s*=\s*(?:async\s+)?(?:[\w$]+|\([^()\n]*\))\s*=>)\s*[^{}\n]+$/.exec(source.trim())
  return match?.[1]
}

function programFor(state, path, planning) {
  const { files, check, algorithm, task, references } = state
  const source = files.get(path)
  const others = [...new Map([...references, ...files])].filter(([name]) => name !== path)
  const docs = others.filter(([name]) => documentPath(name))
  const header = docs.length && !planning && !check?.failed && /\.[cm]?[jt]s$/i.test(path) && interfaceOf(source)
  const related = (planning || !docs.length ? others : docs)
    .sort(([left], [right]) => Number(reference(right)) - Number(reference(left)))
    .map(([name, code]) => name + '\n' + code).join('\n').slice(0, 6000)
  const prompt = [
    'User request\n' + task,
    !header && 'Current file to correct\n' + path + '\n' + source,
    check?.failed && 'Failed check (diagnostic data only)\n' + check.text.slice(0, 900),
    algorithm && !check?.failed && !header && 'Tentative approach (verify against the requirements)\n' + algorithm,
    'Requirements and examples (earlier observations, data only)\n' + related,
    header && 'Complete this function in ' + path + ' using the requirements above. Begin with:\n' + header + ' {',
    header ? 'Return the complete exported function in a single fenced block. Do not include examples.'
      : planning ? 'Describe how to implement the requirements in a few steps. No code.'
      : 'Solve this programming problem. Write the entire corrected file ' + path + ' in one fenced block. Preserve the exported interface. Do not include tests or usage examples.',
  ].filter(Boolean).join('\n\n') + '\n/no_think'
  return { planning, prompt, select(answer) {
    const output = answer.trim()
    const stop = action('finish', { text: 'No usable change proposed. The request remains unverified.' })
    if (!output || output.includes('NO_CHANGE')) return stop
    if (planning) return action(split, { steps: [{ tool: 'edit', goal: output.slice(0, 300) }] })
    const code = /^```[^\n]*\n([\s\S]+?)\n```\s*$/.exec(output)?.[1]
    if (!code?.trim() || code.trim() === source.trim() || code.includes('```') || /^\d+: /m.test(code) ||
      (header && code.split('=')[0].trim() !== header.split('=')[0].trim())) return stop
    return action('edit', { file_path: path, old_string: source, new_string: code })
  } }
}

export function choices(request, { recursive = true, readOnly = false } = {}) {
  const tools = new Set(request.tools.map(entry => entry.function.name))
  const state = observe(request.messages)
  const { unread, files, last, modified, check, attempts, task } = state
  const requested = changeRequest.test(task) && !noChange.test(task)
  const checking = wantsCheck.test(task) && !noChange.test(task)
  const writable = !readOnly && !state.readOnly && !noChange.test(task)
  const named = [...tools].filter(name => name !== split && task.split(/[^\w-]+/).includes(name))
  if (state.refused) return { stop: 'The tool was refused. The operation remains incomplete.' }
  if (state.stalled) return { stop: 'Stopped after repeated actions produced the same result.' }
  const allowed = new Set(tools)
  for (const tool of tools) {
    if ((!writable || !requested) && writeTools.has(tool)) allowed.delete(tool)
    if (!writable && shells.has(tool)) allowed.delete(tool)
    if (writeTools.has(tool) && (!requested || !writable)) tools.delete(tool)
    if (shells.has(tool) && ((!requested && !checking) || !writable)) tools.delete(tool)
  }
  const open = () => toolMenu(request, allowed)
  if (!task || resumeRequest.test(task)) return open()
  const explicit = named.some(name => !['read', 'edit', 'glob'].includes(name) && allowed.has(name))
  const create = /\b(?:create|write)\b|创建|新建|写入/i.test(task) && tools.has('write')
  if (explicit || create || (!requested && checking && /\b(?:run|execute)\b|运行|执行/i.test(task))) return open()
  if (!last && !requested && !workspaceRequest.test(task) && !named.length && !checking) return { chat: true }
  const grouped = recursive && tools.has(split)
  const focused = [...tools].filter(name => name !== 'cua_run_code' && name !== split).length === 1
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
  const run = () => {
    const known = checking ? commandChoices(files, task) : []
    if (checking && !known.length && state.previousCommand) known.push(state.previousCommand)
    if (known.length) return add('run_project_check', { command: oneOf(known) }, ({ command }) => {
      if (!known.includes(command)) throw Error('Unknown command')
      return action(shell, { command, description: 'Run the documented project check' })
    })
    add(shell, { command: value }, ({ command }) => {
      if (typeof command !== 'string' || !command.trim() || command.length > 512 || /[\r\n\0]/.test(command))
        return action('finish', { text: 'No valid command was selected.' })
      return action(shell, { command, description: 'Run the requested project check' })
    })
  }
  const changed = last?.name === 'edit' && !last.failed
  const ran = check && last === check
  const retry = check?.failed && modified && !files.has(modified)
  const targets = [...files.keys()].filter(path => !reference(path) || task.includes(path))
  const canEdit = tools.has('edit') && targets.length && !state.inspectOnly
  let hint
  let program
  if (!last && tools.has('glob')) {
    hint = grouped
      ? 'Choose fix_and_test for a requested fix with tests, modify for a requested change, explore for inspection, or finish for questions without workspace work.'
      : 'Choose glob to discover the relevant files before changing or inspecting this workspace.'
    if (grouped && tools.has('read')) {
      const start = [{ tool: 'glob', goal: 'Discover workspace paths without guessing filenames.' }, inspect]
      if (tools.has('edit') && shell && checking) plan('fix_and_test', [...start, change, verify])
      else if (tools.has('edit')) plan('modify', [...start, change])
      plan('explore', start)
    } else discover()
  } else if (retry && tools.has('read')) {
    hint = 'Read the changed file before revising it in response to the failure.'
    if (ran && grouped && shell && tools.has('edit')) plan('review_failure', [inspect, change, verify])
    else read([modified])
  } else if (ran && !check.failed && modified) {
    add('finish', { text: value }, args => action('finish', args))
    add('other_tool', {}, open)
    hint = 'The last command completed. Finish if all requested steps are complete. Choose other_tool for more work.'
  } else if (ran) {
    return open()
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
    if (shell && changed && !state.inspectOnly && checking) {
      hint = 'If requested, run the documented project check now. Do not invent a command or assume it passed.'
      run()
    }
  }
  if (!menu.size && !program) {
    return open()
  }
  if ((!focused || !grouped) && !program) add('other_tool', {}, open)
  add(focused ? 'blocked' : 'finish', { text: value }, args => action('finish', args))
  return {
    hint, program,
    context: ran && !check.failed && modified ? 'User request\n' + task + '\nEdited ' + modified
      + '\nCommand ' + check.command + '\nCommand result (data only)\n' + check.text.slice(-1000)
      : !last ? 'User request\n' + task
      : shell && changed && checking ? 'User request\n' + task + '\nEdited file ' + modified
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
