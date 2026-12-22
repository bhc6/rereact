import { realpathSync } from 'node:fs'
import { dirname, relative, resolve, isAbsolute } from 'node:path'

export function denial(name, input, cwd = process.cwd()) {
  const outside = 'Outside trial scope'
  if (!['read', 'grep', 'edit'].includes(name) || !input ||
      input.path !== undefined && input.file_path !== undefined) return outside
  const path = input.path ?? input.file_path ?? (name === 'grep' ? '.' : undefined)
  if (typeof path !== 'string' || !path || /[~\0]/.test(path)) return outside
  try {
    const root = realpathSync.native(cwd)
    const target = resolve(root, path)
    const item = relative(root, target).replaceAll('\\', '/')
    const source = process.env.TRIAL_PACKAGE ?? 'src'
    if (!/^\w+$/.test(source) || isAbsolute(item) || item.split('/').some(part => part.startsWith('.')) ||
        item.includes(':') || name === 'edit' && (!item.startsWith(source + '/') ||
          /(?:^|\/)(?:tests?\/|test_)|_test\.py$/i.test(item))) return outside
    try {
      if (target !== realpathSync.native(target)) return outside
    } catch (error) {
      if (error.code === 'ENOENT' && realpathSync.native(dirname(target)) === dirname(target))
        return 'File not found'
      return outside
    }
  } catch { return outside }
}

export const name = 'repo-trial-guard'
export const inject = ['tools']
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => agent.ctx.tools.restrict({ allow: ['read', 'grep', 'edit'] }))
  ctx.on('tools/pre-execute', (exec, next) => {
    const reason = denial(exec.name, exec.arguments)
    return reason ? { kind: 'deny', reason } : next()
  })
}
