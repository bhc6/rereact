export const name = 'dsh-model-headroom'

export function apply(ctx, { modelPolicies }) {
  ctx.on('loader/patch-context', ({ options }, next) => {
    if (options.id === 'compaction-basic') {
      const existing = options.config?.modelPolicies ?? []
      const extra = modelPolicies.filter(policy => !existing.some(item =>
        item.provider === policy.provider && item.model === policy.model))
      if (extra.length) options.config = { ...options.config, modelPolicies: [...existing, ...extra] }
    }
    return next()
  }, { global: true })
}
