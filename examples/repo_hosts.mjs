import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { agentProfile, dsh } from '../native/run.mjs'
import { modelPlan } from '../native/models.mjs'
import { save } from '../native/policy.mjs'

export function requireHostNode(version = process.versions.node) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (!(major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
    || (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))))
    throw Error('DSH trials require Node ^24.22.3 or >=26.13.1, found ' + version)
}

export const piCli = piDirectory => join(piDirectory, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
export const guard = resolve('examples/repo_guard.mjs')
export const piGuard = resolve('examples/repo_pi_guard.mjs')

export function hostConfig({ home, server, model, pi, cli, source }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|comspec|userprofile|home|appdata|localappdata|programfiles|programdata|systemdrive|psmodulepath)$/i.test(name)))
  Object.assign(env, server.env, { DSH_HOME: join(home, 'state'), DSH_TELEMETRY_DISABLED: '1' })
  env.TRIAL_PACKAGE = source
  const config = join(home, 'agent')
  mkdirSync(config)
  const profile = join(config, pi ? 'models.json' : 'profile.json')
  let args
  if (pi) {
    save(profile, { providers: { local: { baseUrl: server.env.REREACT_BASE_URL, api: 'openai-completions',
      apiKey: '$REREACT_API_KEY', models: [{ id: model, reasoning: false, contextWindow: 32768, maxTokens: 768, input: ['text'] }] } } })
    args = [cli, '--offline', '--agent-dir', config, '--no-session', '--tools', 'read,grep,edit',
      '--no-extensions', '--extension', piGuard, '--no-mcp', '--no-skills', '--no-prompt-templates',
      '--no-context-files', '--model', 'local/' + model, '--mode', 'json', '--print']
  } else {
    const patch = agentProfile({ strategy: 'native' }, env, modelPlan({ model, local: true }, env))
    patch.push({ id: 'skill-filesystem', disabled: true }, { id: 'session-title-llm', disabled: true },
      { insert: [{ id: 'repo-trial-guard', name: guard }] })
    save(profile, patch)
    args = [dsh, 'headless', '--patch', profile, '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'ask', '-']
  }
  return { args, env, profile }
}
