export const name = 'docs-only'
export const inject = ['tools']
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => agent.ctx.tools.restrict({ allow: [] }))
  ctx.on('tools/pre-execute', () => ({ kind: 'deny', reason: 'No tools in the docs-only evaluation.' }))
}
