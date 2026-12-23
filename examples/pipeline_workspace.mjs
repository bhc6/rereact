import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceVerifier } from '../native/checks.mjs'
import { transfer } from '../native/workspace.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { digest } from '../native/policy.mjs'

export async function workspaceTrial(task, parts, propose, boundaryCheck) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rr-pipeline-')))
  const editable = [parts.entry.path, parts.stage.path]
  const paths = Object.keys(task.files)
  const config = paths.filter(path => !editable.includes(path))
  const ordered = [...config, parts.stage.path, parts.entry.path]
  const read = (cwd, path) => readFileSync(join(cwd, path), 'utf8')
  const code = cwd => ordered.map(path => read(cwd, path)).join('\n')
  const entry = functionScope(parts.entry.source).name
  const check = async (cwd, signal) => {
    const result = await checkExamples(entry, code(cwd), task.examples, signal)
    return { status: !result ? 'unknown' : result.every(Boolean) ? 'pass' : 'fail' }
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) })
  let review
  try {
    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    for (const path of paths) {
      assert(/^[\w-]+\.js$/.test(path))
      writeFileSync(join(root, path), task.files[path], { flag: 'wx' })
    }
    git('add', '--', ...paths)
    const verify = workspaceVerifier({ root, editable, checks: boundaryCheck ? [check, boundaryCheck] : [check] })
    const result = await propose(async (changes, signal) => {
      review = await verify.review(changes, signal)
      return review
    })
    if (!result.verified) return { ...result, code: undefined }
    assert.equal(review.status, 'pass')
    const patch = read(review.directory, 'changes.patch')
    assert.equal(digest(patch), review.patch)
    transfer(root, review.directory, false)
    for (const edit of result.changes) assert.equal(read(root, edit.path), edit.candidate)
    for (const path of config) assert.equal(read(root, path), task.files[path])
    const delivered = code(root)
    assert.equal((await check(root, AbortSignal.timeout(2000))).status, 'pass')
    if (boundaryCheck) assert.equal((await boundaryCheck(root, AbortSignal.timeout(2000))).status, 'pass')
    transfer(root, review.directory, true)
    for (const path of paths) assert.equal(read(root, path), task.files[path])
    return { ...result, patch, code: delivered, reverted: true }
  } finally {
    if (review?.directory) rmSync(review.directory, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
}
