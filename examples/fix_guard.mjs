import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { version } from '../native/policy.mjs'

export const name = 'trial-guard'
export const inject = ['tools']
export function apply(ctx, { cwd, log }) {
  const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
  const allowed = new Set(['read', 'glob', 'grep', 'edit', 'write', 'rereact_split', shell])
  ctx.on('agent/created', ({ agent }) => {
    const tools = agent.ctx.tools
    tools.restrict({ allow: [...allowed].filter(name => tools.get(name, agent)) })
  })
  const checking = new Map()
  const snapshot = () => {
    try { return [version(cwd, 'source.js'), version(cwd, 'check.cjs')] } catch { return [] }
  }
  ctx.on('tools/pre-execute', (exec, next) => {
    const args = exec.arguments
    const inside = file => typeof file === 'string' && resolve(cwd, file) === resolve(cwd, 'source.js')
    if (!allowed.has(exec.name) || exec.parent ||
        (['write', 'edit'].includes(exec.name) && !inside(args.file_path)) ||
        (exec.name === 'read' && !inside(args.file_path) && resolve(cwd, args.file_path ?? '') !== resolve(cwd, 'check.cjs')) ||
        (['glob', 'grep'].includes(exec.name) && args.path && resolve(cwd, args.path) !== cwd) ||
        (exec.name === shell && (!/^node (?:\.[/\\])?check\.cjs$/.test(args.command) ||
          args.workdir || args.sandbox_permissions || args.run_in_background)))
      return { kind: 'deny', reason: 'Action outside the trial scope.' }
    return next()
  })
  ctx.on('tools/execute', (exec, next) => {
    if (exec.name === shell) checking.set(exec.token, snapshot())
    return next()
  })
  ctx.on('tools/result', (exec, result) => {
    if (!checking.has(exec.token)) return
    const before = checking.get(exec.token)
    checking.delete(exec.token)
    const value = result.value
    const passed = result.isError === false && value?.exitCode === 0 && value.timedOut === false &&
      value.aborted === false && !value.sandbox?.denied && !value.sandbox?.runnerFailed
    appendFileSync(log, JSON.stringify({ before, after: snapshot(), passed, exit: value?.exitCode }) + '\n')
  })
}
