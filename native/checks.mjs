import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalize, prepare } from './workspace.mjs'
import { digest, localPath } from './policy.mjs'

function stage(cwd, paths, changes) {
  const grouped = new Map()
  for (const { path, source, candidate, offset = 1, complete, anchor } of changes) {
    if (!paths.includes(path) || typeof source !== 'string' || !source || typeof candidate !== 'string' ||
        !Number.isSafeInteger(offset) || offset < 1 || complete && offset !== 1) return
    if (!grouped.has(path)) grouped.set(path, [])
    grouped.get(path).push({ source, candidate, first: offset - 1, complete, anchor })
  }
  const staged = new Map()
  for (const [path, parts] of grouped) {
    const target = join(cwd, localPath(cwd, path))
    const original = readFileSync(target, 'utf8')
    const newline = original.includes('\r\n') ? '\r\n' : '\n'
    const lines = original.split(newline)
    let cursor = 0
    const output = []
    for (const { source, candidate, first, complete, anchor } of parts.sort((left, right) => left.first - right.first)) {
      const end = first + source.split('\n').length
      if (first < cursor || end > lines.length || lines.slice(first, end).join('\n') !== source ||
          complete && !(end === lines.length || end === lines.length - 1 && !lines[end])) return
      if (anchor !== undefined) {
        if (typeof anchor !== 'string' || !anchor.trim() || !source.includes(anchor)) return
        const text = lines.join('\n')
        if (text.indexOf(anchor) !== text.lastIndexOf(anchor))
          return { status: 'fail', feedback: 'The source anchor matches multiple locations in the file.' }
      }
      if (cursor < first) output.push(lines.slice(cursor, first).join(newline))
      output.push(candidate.replaceAll('\r\n', '\n').replaceAll('\n', newline))
      cursor = end
    }
    if (cursor < lines.length) output.push(lines.slice(cursor).join(newline))
    staged.set(path, { target, changed: output.join(newline) })
  }
  return staged
}

export function workspaceVerifier({ root, editable, checks, timeout = 30000 }) {
  if (!Array.isArray(editable) || !editable.length || !Array.isArray(checks) || !checks.length ||
      !checks.every(check => typeof check === 'function') || !Number.isSafeInteger(timeout) || timeout < 1)
    throw Error('Expected host-approved paths, checks and timeout')
  const paths = [...editable], authorized = [...checks]
  async function verifyEdit(input, signal, review = false) {
    signal?.throwIfAborted()
    const unknown = { status: 'unknown' }
    const changes = Array.isArray(input) ? input : [input]
    if (!changes.length || changes.length > 64) return unknown
    const dir = mkdtempSync(join(tmpdir(), 'rereact-verify-'))
    const active = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])])
    let retained = false
    try {
      const plan = prepare(realpathSync.native(root), dir, paths)
      const cwd = join(dir, 'work')
      const staged = stage(cwd, paths, changes)
      if (!staged) return unknown
      if (staged.status === 'fail') return staged
      const baseline = []
      if (review) {
        for (const check of authorized) {
          active.throwIfAborted()
          const result = await check(cwd, active)
          if (!['pass', 'fail'].includes(result?.status)) return unknown
          baseline.push({ phase: 'baseline', status: result.status === 'pass' ? 'passed' : 'failed' })
        }
        for (const [path, before] of Object.entries(plan.before))
          if (digest(readFileSync(join(cwd, localPath(cwd, path)))) !== before) return unknown
      }
      for (const { target, changed } of staged.values()) writeFileSync(target, changed)
      for (const check of authorized) {
        active.throwIfAborted()
        const result = await check(cwd, active)
        active.throwIfAborted()
        const failedPaths = Array.isArray(result?.failedPaths) && result.failedPaths.length &&
          result.failedPaths.every(path => staged.has(path)) ? [...new Set(result.failedPaths)] : undefined
        if (result?.status === 'fail') return { status: 'fail', ...(failedPaths && { failedPaths }),
          ...(authorized.length === 1 && Array.isArray(result.checks) && { checks: result.checks }),
          feedback: typeof result.feedback === 'string'
          ? result.feedback.slice(0, 1024) : 'Host check failed' }
        if (result?.status !== 'pass') return unknown
        for (const [path, { target, changed }] of staged)
          if (localPath(cwd, path) !== path || readFileSync(target, 'utf8') !== changed) return unknown
      }
      if (review) {
        const edits = [...staged].map(([path, { changed }]) =>
          ({ path, before: plan.before[path], after: digest(changed) }))
        const patch = finalize(dir, plan, { edits, status: 'passed',
          checks: [...baseline, { phase: 'candidate', status: 'passed' }] })
        active.throwIfAborted()
        retained = true
        return { status: 'pass', directory: dir, patch: digest(patch) }
      }
      return { status: 'pass' }
    } catch {
      signal?.throwIfAborted()
      return unknown
    } finally {
      if (!retained) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  const verify = (input, signal) => verifyEdit(input, signal)
  verify.review = (input, signal) => verifyEdit(input, signal, true)
  return verify
}
