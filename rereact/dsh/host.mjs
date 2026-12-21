import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'

import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as editor from '@deepseek-ai/dsh-tool-str-replace-editor'
import ToolRuntime from '@deepseek-ai/dsh-tools'

import { rereactFactory } from './session.mjs'

const root = await realpath(process.argv[2])
const writable = process.argv[3] === '--write'
const ctx = new Context()
await ctx.plugin(SessionStore)
await ctx.plugin(AgentRegistry)
await ctx.plugin(SystemPrompt, { includeRuntimeContext: false, includeHarnessIdentity: false })
await ctx.plugin(ToolRuntime)
await ctx.plugin(LocalFileSystem, { cwd: root })
await ctx.plugin(editor, { maxOutputChars: 12000 })

const versions = new Map()
const blocked = /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.venv|node_modules|__pycache__|secrets\.json|.*\.(?:key|pem|pfx))$/i

async function checkedPath(path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || /[:\x00-\x1f]/.test(path)) {
    throw new Error('Expected a workspace-relative path')
  }
  let current = root
  for (const part of path.split(/[\\/]/)) {
    if (!part || part === '.') continue
    if (part === '..' || blocked.test(part) || /[. ]$/.test(part)) {
      throw new Error('Path is outside the allowed workspace files')
    }
    current = join(current, part)
    const info = await lstat(current).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info?.isSymbolicLink()) throw new Error('Refusing a symbolic link')
  }
  const target = await ctx.fs.resolve(resolve(current))
  if (!ctx.fs.contains(await ctx.fs.resolve(root), target)) {
    throw new Error('Path escapes the workspace')
  }
  return current
}

async function fingerprint(path) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > 2 * 1024 * 1024 || info.nlink > 1) {
    throw new Error('Expected a single regular file no larger than 2 MiB')
  }
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

async function edit(agent, { args, name, callId }, signal) {
  signal.throwIfAborted()
  if (name !== 'str_replace_editor') throw new Error('Unknown editor tool')
  const { command } = args
  if (command !== 'view' && !writable) throw new Error('Read-only session')
  if (!['view', 'create', 'str_replace'].includes(command)) {
    throw new Error('Unsupported editor command')
  }
  const path = await checkedPath(args.path)
  const key = process.platform === 'win32' ? path.toLowerCase() : path
  const expected = versions.get(key)
  const display = relative(root, path).replaceAll('\\', '/') || '.'
  if (command === 'view' && (await lstat(path)).isDirectory()) {
    const entries = await readdir(path, { withFileTypes: true })
    const visible = entries.filter(entry => !blocked.test(entry.name) && !entry.isSymbolicLink())
    const names = visible.slice(0, 400).map(entry => entry.name + (entry.isDirectory() ? '/' : ''))
    if (visible.length > names.length) names.push('(truncated)')
    return { ok: true, path: display, text: names.join('\n') }
  }
  const before = command === 'create' ? null : await fingerprint(path)
  if (command === 'str_replace' && expected?.version !== before) {
    throw new Error('View the current file before editing it')
  }
  if (command === 'str_replace' && isDeepStrictEqual(expected.edit, { ...args, path: key })) {
    return { ok: true, path: display, text: 'This change is already applied.', version: before }
  }
  signal.throwIfAborted()
  const result = await agent.ctx.tools.execute({
    agent, callId, name,
    arguments: { ...args, path },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  })
  const content = result.content.map(block => block.text).join('\n').replaceAll(root, '.')
  if (result.isError) return { ok: false, text: content }
  const version = await fingerprint(path)
  if (command === 'view' && before !== version) throw new Error('File changed during view')
  const previous = expected?.version === version ? expected.edit : undefined
  versions.set(key, { version, edit: command === 'view' ? previous : { ...args, path: key } })
  return { ok: true, path: display, text: content, version }
}

async function execute(agent, entry, signal) {
  try {
    return await edit(agent, entry, signal)
  } catch (error) {
    return { ok: false, text: String(error.message).replaceAll(root, '.') }
  }
}

await ctx.plugin({
  inject: ['agents', 'sessions', 'tools'],
  apply(runtime) {
    runtime.agents.setFactory(rereactFactory(runtime, execute))
  },
})
const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: root } })
const agent = handle.agent

function request(body) {
  switch (body.op) {
    case 'describe': return { schema: ctx.tools.schemas(agent)[0], sessionId: agent.id }
    case 'start':
      versions.clear()
      return agent.start(body.task)
    case 'answer': return agent.answer(body)
    case 'execute': return agent.dispatch(body.callId)
    case 'edit': return agent.runMaintenance(signal =>
      execute(agent, { args: body.args, name: body.name, callId: randomUUID() }, signal))
    case 'advance': return agent.advance(body)
    case 'finish': return agent.finish({ kind: 'completed' }, body.check)
    case 'cancel': return agent.cancel({ kind: 'user' })
    case 'events': return agent.session.snapshotEvents()
    default: throw new Error('Unknown request')
  }
}

async function respond(line) {
  let id
  try {
    const body = JSON.parse(line)
    id = body.id
    const result = await request(body)
    console.log(JSON.stringify({ id, result: result ?? null }))
  } catch (error) {
    console.log(JSON.stringify({ id, error: String(error.message).replaceAll(root, '.') }))
  }
}

try {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) void respond(line)
} finally {
  await handle.dispose()
  await ctx.fiber.dispose()
}
