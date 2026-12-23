import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { fileURLToPath } from 'node:url'

const routes = [
  ['deepseek-official', 'DeepSeek API', 'DEEPSEEK_API_KEY', 'deepseek-flash', 'DEEPSEEK_MODEL'],
  ['qwen-token-plan', 'Qwen Token Plan', 'QWEN_TOKEN_PLAN_API_KEY', 'qwen4-max', 'QWEN_MODEL'],
  ['openrouter', 'OpenRouter', 'OPENROUTER_API_KEY', 'openai/gpt-4o-mini', 'OPENROUTER_MODEL'],
  ['openai', 'OpenAI', 'OPENAI_API_KEY', 'gpt-4o-mini', 'OPENAI_MODEL'],
  ['google', 'Gemini', 'GEMINI_API_KEY', 'gemini-2.5-flash', 'GEMINI_MODEL'],
]

export const modelKeys = [
  'REREACT_BASE_URL', 'REREACT_API_KEY', 'REREACT_MODEL', 'REREACT_MODELS',
  'REREACT_DEFAULT_PROVIDER', 'REREACT_DEFAULT_MODEL', 'QWEN_TOKEN_PLAN_BASE_URL',
  ...routes.flatMap(([, , key, , model]) => [key, model]),
]

export function endpointUrl(endpoint) {
  if (URL.canParse(endpoint)) {
    const url = new URL(endpoint)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (!url.username && !url.password && !url.search && !url.hash &&
        (url.protocol === 'https:' || (local && url.protocol === 'http:'))) return url.href
  }
  throw Error('Use an HTTPS endpoint or local HTTP server without inline credentials')
}

function gateway(env, ids, local) {
  const baseURL = endpointUrl(env.REREACT_BASE_URL)
  if (!env.REREACT_API_KEY?.trim()) throw Error('Missing REREACT_API_KEY')
  return {
    displayName: local ? 'Local GGUF' : 'ReReAct Gateway', apiKeyEnv: 'REREACT_API_KEY', baseURL, api: 'openai-completions',
    models: ids.map(id => ({ id, contextWindow: local ? 32768 : 65536, maxTokens: local ? 768 : 4096 })),
    retryPolicy: { mode: 'normal', maxRetries: 0 },
  }
}

export function catalog(provider, profile) {
  if (profile?.models) return profile.models
  return getBuiltinModels(provider === 'deepseek-official' ? 'deepseek' : provider)
}

export function modelPlan({ model, gguf, local, available }, env) {
  if (gguf || local) {
    if (!model || !env.REREACT_BASE_URL) throw Error('Missing local model endpoint')
    return { selection: { provider: 'rereact-gateway', model },
      providers: { 'rereact-gateway': gateway(env, [model], true) } }
  }
  const providers = {}
  const defaults = new Map()
  const preferred = env.REREACT_DEFAULT_PROVIDER?.trim()
  const requested = model || env.REREACT_DEFAULT_MODEL?.trim() ||
    (env.REREACT_BASE_URL ? undefined : env.REREACT_MODEL?.trim())
  if (env.REREACT_BASE_URL) {
    const ids = (env.REREACT_MODELS || '').split(',').map(id => id.trim()).filter(Boolean)
    if (env.REREACT_MODEL?.trim()) ids.unshift(env.REREACT_MODEL.trim())
    if ((!preferred || preferred === 'rereact-gateway') && requested &&
        (!ids.length || (model && !env.REREACT_MODELS?.trim()))) ids.push(requested)
    if (!ids.length) throw Error('Set REREACT_MODEL or REREACT_MODELS for REREACT_BASE_URL')
    providers['rereact-gateway'] = gateway(env, [...new Set(ids)], false)
    defaults.set('rereact-gateway', ids[0])
  }
  for (const [route, displayName, apiKeyEnv, fallback, modelKey] of routes) {
    if (!env[apiKeyEnv]?.trim()) continue
    const profile = { displayName, apiKeyEnv }
    let provider = route
    if (route === 'qwen-token-plan' && env.QWEN_TOKEN_PLAN_BASE_URL) {
      profile.baseURL = endpointUrl(env.QWEN_TOKEN_PLAN_BASE_URL)
      if (new URL(profile.baseURL).hostname === 'token-plan.maas.qianwenaiapi.com') {
        provider = 'qwen-token-plan-cn'
        profile.displayName += ' (CN)'
      }
      if (available?.length === 0) continue
      if (available) profile.models = available.map(id => ({ id }))
    }
    if (provider !== 'deepseek-official') providers[provider] = profile
    const entries = catalog(provider, profile)
    defaults.set(provider, env[modelKey]?.trim() || (entries.some(entry => entry.id === fallback) ? fallback : entries[0]?.id))
  }
  if (preferred && !defaults.has(preferred)) throw Error('REREACT_DEFAULT_PROVIDER is not configured')
  if (!defaults.size && !requested) return { providers }
  const candidates = preferred ? [preferred] : [...defaults.keys()]
  const matches = requested
    ? candidates.filter(provider => catalog(provider, providers[provider]).some(entry => entry.id === requested))
    : candidates.slice(0, 1)
  if (matches.length > 1) throw Error('Model exists on multiple providers. Set REREACT_DEFAULT_PROVIDER')
  const provider = matches[0]
  const selected = requested || defaults.get(provider)
  if (!provider || !catalog(provider, providers[provider]).some(entry => entry.id === selected))
    throw Error('Model unavailable. Check the model ID, provider credentials and endpoint')
  return { providers, selection: { provider, model: selected }, official: defaults.has('deepseek-official') }
}

export function gatewayPolicies(providers) {
  return (providers?.['rereact-gateway']?.models ?? []).map(({ id, maxTokens }) => ({
    provider: 'rereact-gateway', model: id, headroomTokens: 4096, maxTokens,
  }))
}

export function agentModels(values, env) {
  const strategy = values.strategy ?? 'auto'
  const named = values.model ?? env.REREACT_DEFAULT_MODEL?.trim()
  const requested = named === 'rereact'
  if (requested && (strategy !== 'auto' || values.guided)) throw Error('rereact requires the automatic runtime')
  const base = modelPlan({ ...values, model: values.localId ?? (requested ? undefined : values.model) },
    env.REREACT_DEFAULT_MODEL === 'rereact' ? { ...env, REREACT_DEFAULT_MODEL: '' } : env)
  if (requested && !base.selection) throw Error('Configure a backing model for rereact')
  if (!base.selection || strategy !== 'auto' || values.guided) return base
  if (!values.gguf && base.selection.provider === 'rereact-gateway' && base.selection.model === 'rereact') return base
  const local = Boolean(values.gguf)
  const provider = local ? 'rereact-gateway' : 'rereact'
  const alias = { provider, model: 'rereact' }
  if (local) {
    const models = base.providers[provider].models
    if (models[0].id === alias.model) throw Error('The local model name rereact is reserved')
    models.push({ ...models[0], id: alias.model, name: 'rereact (' + models[0].id + ')', maxTokens: 3072 })
  }
  const active = requested || (!named && !env.REREACT_DEFAULT_PROVIDER?.trim())
  return { ...base, alias, backing: base.selection, selection: active ? alias : base.selection,
    selectEvidence: values['select-evidence'] === true }
}

export function modelPatch({ providers, selection, alias, backing, selectEvidence }, web = false) {
  const patch = []
  if (Object.keys(providers).length) patch.push({ id: 'llm-pi-ai', config: { providers } })
  if (selection) patch.push({ id: 'agent-default-model', config: selection })
  const modelPolicies = gatewayPolicies(providers)
  if (alias?.provider === 'rereact') {
    const policy = modelPolicies.find(item => item.provider === backing.provider && item.model === backing.model)
    if (policy) modelPolicies.push({ ...policy, ...alias })
    patch.push({ insert: [{ id: 'rereact-runtime', name: fileURLToPath(new URL('./runtime.mjs', import.meta.url)),
      config: { backing, selectEvidence } }] })
  }
  if (modelPolicies.length) patch.push(web
    ? { insert: [{ id: 'dsh-model-headroom', name: fileURLToPath(new URL('./host/compaction.mjs', import.meta.url)),
      config: { modelPolicies } }] }
    : { id: 'compaction-basic', config: { modelPolicies } })
  return patch
}

export async function planModels(env, signal) {
  if (!env.QWEN_TOKEN_PLAN_BASE_URL || !env.QWEN_TOKEN_PLAN_API_KEY?.trim()) return
  const url = new URL(endpointUrl(env.QWEN_TOKEN_PLAN_BASE_URL))
  if (!['token-plan.maas.qianwenaiapi.com', 'token-plan.maas.qwencloudapi.com'].includes(url.hostname)) return
  try {
    const response = await fetch(url.href.replace(/\/$/, '') + '/models', {
      headers: { Authorization: 'Bearer ' + env.QWEN_TOKEN_PLAN_API_KEY }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })
    if (response.ok) {
      const ids = new Set((await response.json()).data.map(entry => entry.id))
      const known = getBuiltinModels(url.hostname.includes('qianwen') ? 'qwen-token-plan-cn' : 'qwen-token-plan')
      const available = known.map(entry => entry.id).filter(id => ids.has(id))
      if (!available.length) console.error('Qwen returned no supported chat models. Omitting this provider.')
      return available
    }
  } catch {
    signal.throwIfAborted()
  }
  console.error('Qwen model listing unavailable. Using the installed DSH catalog.')
}
