import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync, realpathSync, lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export const digest = data => createHash('sha256').update(data).digest('hex')

export function save(file, data) {
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, file)
}

export function localPath(root, path) {
  if (typeof path !== 'string' || path.includes('\0')) throw Error('Invalid path')
  const target = resolve(root, path)
  const key = relative(root, target)
  const realRoot = realpathSync.native(root)
  const realTarget = realpathSync.native(target)
  const canonicalTarget = resolve(realRoot, key)
  const canonicalKey = relative(realRoot, realTarget)
  if (isAbsolute(key) || key.split(sep).some(part => /^(?:\.\.|\.git|\.env(?:\..*)?)$/i.test(part) || part.includes(':'))
    || isAbsolute(canonicalKey) || canonicalKey.split(sep).some(part => /^(?:\.\.|\.git|\.env(?:\..*)?)$/i.test(part) || part.includes(':'))
    || relative(canonicalTarget, realTarget) !== '') throw Error('Path outside the permitted workspace or linked')
  return key.split(sep).join('/')
}

// Files a model should not be shown even when they sit inside the workspace.
// Matches the blocklist rereact/dsh/host.mjs applies on the Python side, so
// the two editors refuse the same things.
//
// Applied where a MODEL asks to read, not inside localPath: workspace.mjs
// also calls localPath on every tracked file to build the review copy, and a
// repository that tracks a development certificate must still be copyable.
const credential = /^(?:\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|\.netrc|secrets\.json|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:key|pem|pfx|p12|keystore|jks))$/i

export function modelReadable(key) {
  if (key.split('/').some(part => credential.test(part))) throw Error('Credential files are not shown to the model')
  return key
}

export function version(root, path) {
  const file = resolve(root, localPath(root, path))
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error('Expected regular file up to 8 MiB')
  return digest(readFileSync(file))
}

export function integer(value, fallback, max) {
  const number = Number(value ?? fallback)
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw Error('Expected integer from 1 to ' + max)
  return number
}

export class Budget {
  active = 0
  queue = []

  constructor(settings, stats, persist) {
    this.limit = integer(settings.calls, 16, 256)
    this.parallel = integer(settings.parallel, 2, 8)
    this.stats = stats
    this.persist = persist
  }

  available(worker) {
    return this.limit - this.stats.calls - (worker ? 2 : 0)
  }

  async acquire(signal) {
    signal?.throwIfAborted()
    if (this.active < this.parallel) {
      this.active++
      return
    }
    const pending = Promise.withResolvers()
    const abort = () => {
      this.queue.splice(this.queue.indexOf(pending), 1)
      pending.reject(signal.reason)
    }
    pending.take = () => {
      signal?.removeEventListener('abort', abort)
      pending.resolve()
    }
    this.queue.push(pending)
    signal?.addEventListener('abort', abort, { once: true })
    await pending.promise
  }

  release() {
    if (this.queue.length) this.queue.shift().take()
    else this.active--
  }

  async *stream(options, next, worker) {
    await this.acquire(options.signal)
    try {
      options.signal?.throwIfAborted()
      if (this.available(worker) <= 0) throw Error('Shared request budget exhausted')
      this.stats.calls++
      this.stats.peak = Math.max(this.active, this.stats.peak)
      this.persist()
      for await (const chunk of next()) {
        if (chunk.type === 'usage') {
          const usage = chunk.usage
          this.stats.tokens += usage.totalTokens ?? (usage.inputTokens + usage.outputTokens
            + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
          this.stats.cached += usage.cacheReadTokens ?? 0
        }
        yield chunk
      }
    } finally {
      this.release()
      this.persist()
    }
  }
}

export function route({ depth, pending, available, tasks, parallel, history }) {
  const confidence = (history.passed + 1) / (history.tried + 2)
  const estimate = Math.max(2, Math.ceil(1 / confidence))
  if (depth >= 3 || tasks >= 12 || available < estimate) return 'solve'
  if (pending >= parallel) return 'wait'
  return 'split'
}

export function checked(result) {
  const value = result?.value
  if (result?.isError !== false || !Number.isInteger(value?.exitCode)
    || value.timedOut !== false || value.aborted !== false || value.exitCode < 0) return 'unknown'
  return value.exitCode === 0 ? 'passed' : 'failed'
}

export async function claim(board, agent, allowed, signal) {
  for (const task of board.listTasks(agent)) {
    if (!allowed.has(task.id) || !task.ready || task.status !== 'pending') continue
    try {
      return await board.updateTask(agent, {
        taskId: task.id, expectedRevision: task.revision, action: 'claim',
      }, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error.code !== 'TEAM_TASK_STALE_REVISION') throw error
    }
  }
  throw Error('No ready task in this run')
}
