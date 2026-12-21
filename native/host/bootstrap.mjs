import { catalog } from '../models.mjs'

export const name = 'dsh-workspace-defaults'
export const inject = ['workspaceRegistry', 'agentDefaultModel', 'configEditor']

export async function initialize(ctx, { root, plan, chooseDefault }) {
  await ctx.workspaceRegistry.initializeDefault(async () => root)
  if (!plan?.selection) return
  const saved = ctx.agentDefaultModel.currentSelection()
  const profile = plan.providers[saved.provider]
  const configured = profile || (plan.official && saved.provider === 'deepseek-official')
  const valid = (configured && catalog(saved.provider, profile).some(entry => entry.id === saved.model))
    || (saved.provider === plan.alias?.provider && saved.model === plan.alias?.model)
  if (valid && !chooseDefault) plan.selection = { provider: saved.provider, model: saved.model }
  else if (saved.provider !== plan.selection.provider || saved.model !== plan.selection.model) {
    void ctx.get('loader').await().then(() => ctx.agentDefaultModel.saveSelection(plan.selection))
      .catch(() => ctx.logger.warn('Unable to set the initial model. Select a model in the DSH composer.'))
  }
}

export const apply = initialize
