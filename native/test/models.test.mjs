import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { agentProfile } from '../run.mjs'
import { modelPlan, planModels } from '../models.mjs'

test('both patch exports read the trusted env file and leave credential values out', context => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-env-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'provider.env')
  writeFileSync(file, ['REREACT_API_KEY=test-only-secret', 'REREACT_BASE_URL=https://example.org/v1',
    'REREACT_MODELS=first,second', 'REREACT_DEFAULT_MODEL=second', 'REREACT_DEFAULT_PROVIDER=rereact-gateway'].join('\n'))
  const cli = process.env.REREACT_TEST_CLI ?? fileURLToPath(new URL('../cli.mjs', import.meta.url))
  for (const flags of [[], ['--agent']]) {
    const output = execFileSync(process.execPath, [cli, ...flags, '--print-patch', '--env', file], { encoding: 'utf8' })
    assert.doesNotMatch(output, /test-only-secret/)
    assert.deepEqual(JSON.parse(output).find(row => row.id === 'agent-default-model').config,
      { provider: 'rereact-gateway', model: 'second' })
  }
})

test('web profiles register configured catalog routes and a usable default model', () => {
  const profile = agentProfile({}, {
    QWEN_TOKEN_PLAN_BASE_URL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', QWEN_TOKEN_PLAN_API_KEY: 'qwen-secret',
    OPENAI_API_KEY: 'openai-secret', OPENROUTER_API_KEY: 'router-secret', GEMINI_API_KEY: 'gemini-secret',
  })
  const llm = profile.find(row => row.id === 'llm-pi-ai')
  const defaults = profile.find(row => row.id === 'agent-default-model')
  assert.deepEqual(Object.keys(llm.config.providers), ['qwen-token-plan-cn', 'openrouter', 'openai', 'google'])
  assert.deepEqual(defaults.config, { provider: 'rereact', model: 'rereact' })
  assert.deepEqual(profile.find(row => row.insert?.[0].id === 'rereact-runtime').insert[0].config.backing,
    { provider: 'qwen-token-plan-cn', model: 'qwen4-max' })
  assert.equal(llm.config.providers['qwen-token-plan-cn'].baseURL, 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1')
  assert.ok(!JSON.stringify(profile).includes('qwen-secret'))
  assert.ok(!JSON.stringify(profile).includes('openai-secret'))
})

test('the default provider and model can be selected through the environment', () => {
  const profile = agentProfile({}, {
    QWEN_TOKEN_PLAN_API_KEY: 'qwen-secret', REREACT_DEFAULT_PROVIDER: 'openai',
    OPENAI_API_KEY: 'openai-secret', REREACT_DEFAULT_MODEL: 'gpt-4.1-mini',
  })
  const defaults = profile.find(row => row.id === 'agent-default-model')
  assert.deepEqual(defaults.config, { provider: 'openai', model: 'gpt-4.1-mini' })
})

test('DeepSeek stays on the stock adapter and an unconfigured profile retains the DSH setup flow', () => {
  assert.deepEqual(agentProfile({ strategy: 'native' }, {}), [])
  assert.deepEqual(agentProfile({ strategy: 'native' }, { DEEPSEEK_API_KEY: 'key' }), [
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-flash' } },
  ])
  assert.deepEqual(modelPlan({}, { OPENAI_API_KEY: ' ', GEMINI_API_KEY: 'key' }).selection,
    { provider: 'google', model: 'gemini-2.5-flash' })
})

test('invalid defaults never silently route to another provider', () => {
  const env = { OPENAI_API_KEY: 'private', QWEN_TOKEN_PLAN_API_KEY: 'secret' }
  assert.throws(() => modelPlan({}, { ...env, REREACT_DEFAULT_PROVIDER: 'google' }), /not configured/)
  assert.throws(() => modelPlan({}, { ...env, REREACT_DEFAULT_MODEL: 'not-in-catalog' }), /unavailable/)
  assert.throws(() => modelPlan({}, { ...env, REREACT_DEFAULT_MODEL: 'gpt-4.1-mini',
    REREACT_DEFAULT_PROVIDER: 'qwen-token-plan' }), /unavailable/)
  assert.deepEqual(modelPlan({}, { ...env, REREACT_DEFAULT_MODEL: 'gpt-4.1-mini' }).selection,
    { provider: 'openai', model: 'gpt-4.1-mini' })
  assert.deepEqual(modelPlan({}, { ...env, QWEN_MODEL: 'qwen3.6-flash' }).selection,
    { provider: 'qwen-token-plan', model: 'qwen3.6-flash' })
})

test('selecting a model leaves other providers available and respects the intended endpoint', () => {
  const env = { QWEN_TOKEN_PLAN_API_KEY: 'qwen-secret',
    QWEN_TOKEN_PLAN_BASE_URL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    OPENROUTER_API_KEY: 'router-secret' }
  const plan = modelPlan({ model: 'openai/gpt-4o-mini' }, env)
  assert.deepEqual(plan.selection, { provider: 'openrouter', model: 'openai/gpt-4o-mini' })
  assert.deepEqual(Object.keys(plan.providers), ['qwen-token-plan-cn', 'openrouter'])
  assert.throws(() => modelPlan({ model: 'qwen4-max', available: ['qwen3.6-flash'] }, env), /unavailable/)
  assert.deepEqual(Object.keys(modelPlan({ available: [] }, env).providers), ['openrouter'])
})

test('custom gateway deduplicates models, refuses unsafe endpoints and isolates GGUF routes', () => {
  const env = { REREACT_BASE_URL: 'http://localhost:9000/v1', REREACT_API_KEY: 'private',
    REREACT_MODELS: 'first, second,first', OPENAI_API_KEY: 'private' }
  const auto = modelPlan({}, env)
  assert.deepEqual(auto.providers['rereact-gateway'].models.map(model => model.id), ['first', 'second'])
  assert.equal(auto.selection.model, 'first')
  for (const value of ['http://outside.test', 'https://user:secret@outside.test', 'https://outside.test?key=secret']) {
    assert.throws(() => modelPlan({}, { ...env, REREACT_BASE_URL: value }), /HTTPS/)
  }
  assert.throws(() => modelPlan({}, { ...env, REREACT_API_KEY: '' }), /Missing REREACT_API_KEY/)
  const explicit = modelPlan({ model: 'second' }, env)
  assert.deepEqual(Object.keys(explicit.providers), ['rereact-gateway', 'openai'])
  assert.deepEqual(explicit.selection, { provider: 'rereact-gateway', model: 'second' })
  assert.deepEqual(modelPlan({ model: 'pinned' }, { ...env, REREACT_MODEL: 'first', REREACT_MODELS: '' }).selection,
    { provider: 'rereact-gateway', model: 'pinned' })
  assert.deepEqual(modelPlan({}, { ...env, REREACT_MODEL: 'first', REREACT_DEFAULT_PROVIDER: 'openai' }).selection,
    { provider: 'openai', model: 'gpt-4o-mini' })
  assert.throws(() => modelPlan({ model: 'gpt-4o-mini' }, { ...env, REREACT_MODELS: 'gpt-4o-mini' }), /multiple/)
  const local = modelPlan({ gguf: 'local.gguf', model: 'local' }, env)
  assert.deepEqual(Object.keys(local.providers), ['rereact-gateway'])
  assert.equal(local.providers['rereact-gateway'].models[0].maxTokens, 768)
})

test('Qwen Web lists only known chat models from the account, with offline catalog fallback', async context => {
  const env = { QWEN_TOKEN_PLAN_BASE_URL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    QWEN_TOKEN_PLAN_API_KEY: 'private' }
  const request = context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ id: 'qwen3.6-flash' }, { id: 'image-only' }] }))
  const available = await planModels(env, context.signal)
  assert.deepEqual(available, ['qwen3.6-flash'])
  assert.equal(request.mock.calls[0].arguments[0], env.QWEN_TOKEN_PLAN_BASE_URL + '/models')
  assert.equal(request.mock.calls[0].arguments[1].redirect, 'error')
  const plan = modelPlan({ available }, env)
  assert.equal(plan.selection.model, 'qwen3.6-flash')
  assert.deepEqual(plan.providers['qwen-token-plan-cn'].models, [{ id: 'qwen3.6-flash' }])
  request.mock.mockImplementation(async () => Response.json({ data: [{ id: 'image-only' }] }))
  assert.deepEqual(await planModels(env, context.signal), [])
  request.mock.mockImplementation(async () => { throw Error('offline') })
  assert.equal(await planModels(env, context.signal), undefined)
  assert.equal(await planModels({ ...env, QWEN_TOKEN_PLAN_BASE_URL: 'https://example.org' }, context.signal), undefined)
  assert.equal(request.mock.callCount(), 3)
})
