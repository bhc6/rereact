import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, copyFileSync, writeFileSync, realpathSync, lstatSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { digest, localPath, save, version } from './policy.mjs'

function git(cwd, args, input, expected = 0) {
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd, input, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  })
  if (result.error) throw result.error
  if (result.status !== expected) throw Error(result.stderr.toString() || 'Unexpected Git status')
  return result.stdout
}

function files(root) {
  if (git(root, ['rev-parse', '--show-prefix']).toString().trim()) throw Error('Use the Git workspace root')
  return git(root, ['ls-files', '--cached', '-z']).toString().split('\0')
    .filter(path => path && !/(^|\/)\.env($|\.)/i.test(path)).sort()
}

function matches(root, snapshot) {
  if (JSON.stringify(files(root)) !== JSON.stringify(Object.keys(snapshot).sort())) throw Error('Tracked files changed')
  for (const [path, expected] of Object.entries(snapshot)) {
    if (version(root, path) !== expected) throw Error('Stale workspace: ' + path)
  }
}

export function prepare(root, dir, editable) {
  const work = join(dir, 'work')
  if (!editable.length || new Set(editable).size !== editable.length) throw Error('Expected distinct editable files')
  const before = Object.create(null)
  mkdirSync(work)
  for (const path of files(root)) {
    if (localPath(root, path) !== path) throw Error('Unsupported path: ' + path)
    const file = join(root, path)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error('Unsupported tracked file: ' + path)
    const target = join(work, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file, target)
    before[path] = version(work, path)
  }
  for (const path of editable) {
    if (!Object.hasOwn(before, path)) throw Error('Specify a tracked editable file with a relative path: ' + path)
    const original = join(dir, 'base', path)
    mkdirSync(dirname(original), { recursive: true })
    copyFileSync(join(work, path), original)
  }
  const plan = { root, before, editable, status: 'prepared' }
  save(join(dir, 'plan.json'), plan)
  return plan
}

export function finalize(dir, plan, report) {
  const { before, root, editable } = plan
  matches(root, before)
  if (report.status !== 'passed' || report.checks[0]?.phase !== 'baseline'
    || !['failed', 'passed'].includes(report.checks[0].status) || report.checks.at(-1)?.phase !== 'candidate'
    || report.checks.at(-1).status !== 'passed') throw Error('No passing candidate verification')
  const after = { ...before }
  for (const edit of report.edits) {
    if (!editable.includes(edit.path) || after[edit.path] !== edit.before || !edit.after
      || (edit.failed && edit.before !== edit.after)) throw Error('Unconfirmed edit')
    after[edit.path] = edit.after
  }
  const chunks = []
  for (const [path, hash] of Object.entries(after)) {
    if (version(join(dir, 'work'), path) !== hash) throw Error('Unattributed change: ' + path)
    if (before[path] === hash) continue
    if (version(join(dir, 'base'), path) !== before[path]) throw Error('Stale base')
    chunks.push(git(dir, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-prefix',
      '--binary', '--', 'base/' + path, 'work/' + path], undefined, 1))
  }
  if (!chunks.length) throw Error('No attributable changes')
  const patch = Buffer.concat(chunks)
  git(root, ['apply', '--check', '--whitespace=nowarn', '-'], patch)
  writeFileSync(join(dir, 'changes.patch'), patch, { mode: 0o600, flag: 'wx' })
  save(join(dir, 'plan.json'), { ...plan, after, patch: digest(patch), status: 'verified' })
  return patch
}

export function transfer(root, dir, reverse) {
  const file = join(dir, 'plan.json')
  const plan = JSON.parse(readFileSync(file, 'utf8'))
  if (realpathSync.native(root) !== plan.root || plan.status !== (reverse ? 'applied' : 'verified'))
    throw Error('Wrong workspace or operation state')
  const patch = readFileSync(join(dir, 'changes.patch'))
  if (digest(patch) !== plan.patch) throw Error('Changed patch')
  const args = ['apply', '--whitespace=nowarn', ...(reverse ? ['--reverse'] : [])]
  git(root, [...args, '--check', '-'], patch)
  const lock = join(dir, plan.status + '.lock')
  writeFileSync(lock, '', { flag: 'wx' })
  try {
    matches(root, reverse ? plan.after : plan.before)
  } catch (error) {
    unlinkSync(lock)
    throw error
  }
  save(file, { ...plan, status: 'applying' })
  git(root, [...args, '-'], patch)
  matches(root, reverse ? plan.before : plan.after)
  save(file, { ...plan, status: reverse ? 'reverted' : 'applied' })
}
