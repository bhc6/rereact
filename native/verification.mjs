import { checked, digest, version } from './policy.mjs'

const shells = new Set(['bash', 'pwsh'])
const writes = new Set(['edit', 'write', 'apply_patch'])
const limited = /\b(?:do not|don['’]t|not|no|never|without|only|once|stop|avoid|read[- ]only|unless|except|after approval|ask first|dry[- ]run|skip|refrain)\b|不要|禁止|无需|仅限|只[读运行做]|一次|别[再改]|不得|先问|不允许|勿|不重试|不再|不用|别运行|不执行|不能/i
const simple = /^(?:node [\w./-]+\.[cm]?js|python3? [\w./-]+\.py|(?:npm|yarn|pnpm|cargo|go) test|pytest|python3? -m pytest)$/
const isCheck = command => /^(?:(?:npm|yarn|pnpm|cargo|go|bun|deno|make|gradle|mvn)(?: run)? (?:test|check|verify|build)|(?:python3? -m )?(?:pytest|unittest)|node --test)(?:\s|$)/.test(command)
  || /^(?:node|python3?) (?:[\w.-]+\/)*(?:[\w.-]*[._-])?(?:tests?|check|verify|validate|spec)(?:[._-][\w.-]+)*\.(?:[cm]?js|py)$/.test(command)

export function checkRequested(text) {
  return /\b(?:fix|repair|implement|correct|update)\b|修复|修好|实现|纠正|修改/i.test(text) &&
    /\b(?:tests?|verify|checks?|validate|pytest|run)\b|测试|验证|检查|运行/i.test(text) && !limited.test(text)
}

export function repositoryIssue(goal) {
  const [instruction, ...parts] = goal.trim().split(/\r?\n\s*\r?\n/)
  const issue = parts.length ? parts.join('\n\n').trim() : instruction
  if (!issue || issue.length > 8000 || !checkRequested(instruction) ||
      !/^(?:please\s+)?(?:fix|repair|implement|correct|update)\b|^(?:请)?(?:修复|修好|实现|修改)/i.test(instruction) ||
      !/\b(?:repo|repository|project|codebase)\b|仓库|项目/i.test(instruction) ||
      !/\b(?:edit|modify|change|update)\b|修改|编辑/i.test(instruction) ||
      !/(?:\b(?:run|execute)\s+(?:the\s+)?(?:relevant\s+)?|(?:运行|执行)\s*)pytest(?:\s+tests?)?(?=[.,!。，！]|$)/i.test(instruction) ||
      /[\/\\\x60?？]|\b(?:if|before|until|instead|ask|permission|manually|wait|first|after|plan|prompt|later|unless|example|hypothetical|would|could|explain|describe|simulate|suggest)\b|如果|之前|手动|等待|稍后|计划|解释|示例|假设/i.test(instruction) ||
      /\b(?:never|avoid|skip|stop|without|only|unless|except|once|read[- ]only|dry[- ]run|ask first|wait for|after approval)\b|\b(?:not|no|don['’]t)\s+(?:\w+\s+){0,2}(?:use|run|execute|call|edit|write|change|modify|touch|access|read|search|tools?|tests?|retry|pytest)\b|不要|禁止|只读|仅限|别改|不得|先问|不能|勿/i.test(issue)) return
  return issue
}

export function repairTarget(goal) {
  if (!checkRequested(goal) || !/^(?:please\s+)?(?:fix|repair|correct)\b|^(?:请)?修[复好正]/i.test(goal.trim())) return
  const quoted = [...goal.matchAll(/\x60([^\x60\n]+)\x60/g)]
  if (quoted.length !== 2 || !/(?:^|[.!?,，。！？\n]|\band\b)\s*(?:please\s+|请)?(?:run|execute|运行|执行)\s*$/i.test(goal.slice(0, quoted[1].index))) return
  const [[, path], [, command]] = quoted
  if (!/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/.test(path) || path.length > 240 || command.endsWith(' ' + path) ||
      !simple.test(command) || !isCheck(command) || command.includes('..') || command.includes(' /') ||
      /\b(?:if|before|until|instead|example|either|ask|permission|explain how|manually|wait|first|after|plan|prompt|later)\b|如果|之前|示例|先征求|手动|等待|稍后|计划|再运行/.test(goal.toLowerCase())) return
  return { path, command }
}

export const marker = '<system-reminder>ReReAct verification '
export class Verification {
  paths = new Set()
  running = new Map()
  failures = new Set()
  successes = new Map()
  reminders = new Set()
  revision = 0
  changed = false
  stopped = false

  constructor(root, goal, local, repositoryRepair = false) {
    this.root = root
    this.target = repairTarget(goal)
    this.repository = local && repositoryRepair && !this.target && Boolean(repositoryIssue(goal))
    if (this.repository) {
      this.local = true
      this.explicit = []
      return
    }
    this.explicit = [...new Set([...goal.matchAll(/\x60([^\x60\n]+)\x60/g)].map(match => match[1])
      .filter(cmd => simple.test(cmd) && isCheck(cmd)))]
    this.local = local && this.target
    if (this.local) this.outcome = 'ready'
  }

  snapshot() {
    try {
      return digest(JSON.stringify([...this.paths].map(path => [path, version(this.root, path)])))
    } catch { return undefined }
  }

  staleTarget() {
    if (!this.local || !this.paths.size) return false
    if (this.expected && this.expected === this.snapshot()) return false
    this.stopped = true
    return true
  }

  start(exec) {
    if (this.stopped || !shells.has(exec.name)) return
    const command = typeof exec.arguments?.command === 'string' && exec.arguments.command.trim()
    if (!command || (this.explicit.length ? !this.explicit.includes(command) || exec.arguments.workdir
      : !isCheck(command) || /[;&|<>\r\n]/.test(command))) return
    const key = this.explicit.length ? command : digest(JSON.stringify([exec.name, command, exec.arguments.workdir ?? '']))
    this.running.set(exec.token, { key, revision: this.revision, snapshot: this.snapshot() })
  }

  observe(exec, result, dispatched) {
    const value = result.value
    const pending = this.running.get(exec.token)
    this.running.delete(exec.token)
    if (this.stopped) return
    if (!dispatched || exec.signal.aborted || ['ApprovalError', 'AbortError'].includes(result.error?.info?.name) ||
        value?.aborted || value?.cancelled || value?.timedOut || value?.sandbox?.denied || value?.sandbox?.runnerFailed) {
      this.stopped = true
      return
    }
    if (this.repository && result.isError && !pending) {
      this.stopped = true
      return
    }
    if (exec.name === 'read' && (this.repository || this.target && exec.arguments?.file_path === this.target.path) && !result.isError) {
      if (this.staleTarget()) return
      this.paths.add(exec.arguments.file_path)
      if (this.local) this.expected = this.snapshot()
    }
    if (writes.has(exec.name) && !result.isError) {
      const paths = exec.name === 'apply_patch' ? value?.affectedPaths : [exec.arguments?.file_path]
      for (const path of paths ?? []) this.paths.add(path)
      this.changed = true
      this.revision++
      this.successes.clear()
      if (this.local) this.expected = this.snapshot()
      this.passed = undefined
      if (!paths?.length || value?.operations?.some(op => op.status !== 'applied' && op.status !== 'completed')) {
        this.stopped = true
        return
      }
    }
    if (!pending) return
    const status = checked(result)
    if (status === 'unknown' || value.signal || pending.revision !== this.revision ||
        !pending.snapshot || this.snapshot() !== pending.snapshot) {
      this.stopped = true
      this.outcome = 'unknown'
      return
    }
    if (status === 'failed') {
      this.failures.add(pending.key)
      this.successes.delete(pending.key)
      this.passed = undefined
    } else {
      this.failures.delete(pending.key)
      this.successes.set(pending.key, pending.snapshot)
      const complete = !this.failures.size && this.explicit.every(key => this.successes.get(key) === pending.snapshot)
      this.passed = complete ? pending.snapshot : undefined
      if (complete) this.changed = false
    }
    this.outcome = this.failures.size ? 'failed' : this.passed ? 'passed' : 'unknown'
  }

  note() {
    if (!this.local) return
    let status = this.outcome
    this.outcome = undefined
    if (this.stopped || this.staleTarget() || (status === 'passed' && this.snapshot() !== this.passed)) status = 'unknown'
    if (this.repository) status = 'repository-' + (status ?? 'active')
    if (status) return marker + status + '</system-reminder>'
  }

  reminder() {
    if (this.stopped || this.local) return
    const snapshot = this.snapshot()
    const stale = this.passed && this.passed !== snapshot
    const missing = this.explicit.filter(key => !snapshot || this.successes.get(key) !== snapshot)
    if (!this.failures.size && !this.changed && !stale && !missing.length) return
    const key = JSON.stringify([snapshot, [...this.failures].sort(), missing])
    if (this.reminders.has(key) || this.reminders.size >= 3) return
    this.reminders.add(key)
    const reason = this.failures.size ? 'A check failed and has no matching successful rerun.'
      : 'A change has no subsequent recognized check on the current version.'
    return 'The requested action still needs verification. ' + reason
      + (missing.length ? ' Pending checks on the current version: ' + missing.join(', ') + '.' : '')
      + ' Inspect the failure and current source. '
      + 'If appropriate and permitted, correct the cause and rerun the requested check. Respect refusals. '
      + 'If blocked, explain what remains unverified.'
  }
}
