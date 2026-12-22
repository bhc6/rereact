import { documentedCalls, refineExamples } from './example-repair.mjs'

export async function observeExamples(name, code, examples, signal) {
  if (!/^[a-zA-Z_$][\w$]*$/.test(name) || !examples.length || examples.length > 16 || code.length > 9000) return
  signal.throwIfAborted()
  const { getQuickJS } = await import('quickjs-emscripten')
  const engine = await getQuickJS()
  const expires = performance.now() + 350
  const results = []
  for (const { args, value } of examples) {
    signal.throwIfAborted()
    if (performance.now() >= expires) return
    const vm = engine.newContext()
    try {
      vm.runtime.setMemoryLimit(8 * 1024 * 1024)
      vm.runtime.setMaxStackSize(256 * 1024)
      vm.runtime.setInterruptHandler(() => signal.aborted || performance.now() >= expires)
      const input = JSON.stringify(JSON.stringify(args))
      const result = vm.evalCode(code + '\n;JSON.stringify(' + name + '(...JSON.parse(' + input + ')))')
      if (result.error) {
        result.error.dispose()
        return
      }
      try {
        if (vm.typeof(result.value) !== 'string') return
        const serialized = vm.getString(result.value)
        if (serialized.length > 4096) return
        const actual = JSON.parse(serialized)
        results.push({ passed: serialized === JSON.stringify(value), actual })
      } catch { return } finally { result.value.dispose() }
    } finally {
      vm.dispose()
    }
  }
  return results
}

export async function checkExamples(name, code, examples, signal) {
  const observations = await observeExamples(name, code, examples, signal)
  return observations?.map(item => item.passed)
}

export async function verifiedProposal(original, proposal, ask, signal) {
  const spec = documentedCalls(original)
  if (!spec) return
  const baseline = await checkExamples(spec.name, original, spec.examples, signal)
  if (!baseline) return
  const preserves = results => results && baseline.every((passed, index) => !passed || results[index])
  const proposed = proposal && await checkExamples(spec.name, proposal, spec.examples, signal)
  const initial = preserves(proposed) ? proposal : original
  const refined = await refineExamples(original, initial, {
    check: checkExamples, signal, observe: observeExamples,
    infer: prompt => ask(prompt.replace(/\n\/no_think$/, ''), 768),
  })
  signal.throwIfAborted()
  return refined.selected
}
