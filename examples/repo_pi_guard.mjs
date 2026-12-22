import { denial } from './repo_guard.mjs'

export default function guard(pi) {
  pi.on('tool_call', event => {
    const reason = denial(event.toolName, event.input)
    if (reason) return { block: true, reason }
  })
}
