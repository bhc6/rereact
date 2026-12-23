import { documentedCalls, refineExamples } from './example-repair.mjs'

function errorCategory(vm, classify, error) {
  if (!classify) return 'evaluation-error'
  const answer = vm.callFunction(classify, vm.undefined, error)
  if (answer.error) {
    answer.error.dispose()
    return 'evaluation-error'
  }
  try { return vm.getString(answer.value) } finally { answer.value.dispose() }
}

export async function observeExamples(name, code, examples, signal, onIssue) {
  if (!/^[a-zA-Z_$][\w$]*$/.test(name) || !examples.length || examples.length > 16 || code.length > 9000) return
  signal.throwIfAborted()
  const { getQuickJS } = await import('quickjs-emscripten')
  const engine = await getQuickJS()
  const expires = performance.now() + 350
  const results = []
  for (const { args, value } of examples) {
    signal.throwIfAborted()
    if (performance.now() >= expires) { onIssue?.('deadline'); return }
    const vm = engine.newContext()
    try {
      vm.runtime.setMemoryLimit(8 * 1024 * 1024)
      vm.runtime.setMaxStackSize(256 * 1024)
      vm.runtime.setInterruptHandler(() => signal.aborted || performance.now() >= expires)
      const input = JSON.stringify(JSON.stringify(args))
      const classifier = onIssue && vm.evalCode(
        '((proto, syntax, reference, type) => error => {' +
        'const kind = proto(error); return kind === syntax ? "SyntaxError" : kind === reference ? "ReferenceError" : ' +
        'kind === type ? "TypeError" : "evaluation-error"' +
        '})(Object.getPrototypeOf, SyntaxError.prototype, ReferenceError.prototype, TypeError.prototype)')
      if (classifier?.error) {
        classifier.error.dispose()
        return
      }
      let result, category
      try {
        result = vm.evalCode(code + '\n;JSON.stringify(' + name + '(...JSON.parse(' + input + ')))')
        if (result.error) {
          try {
            if (performance.now() < expires) category = errorCategory(vm, classifier?.value, result.error)
          } finally { result.error.dispose() }
        }
      } finally { classifier?.value?.dispose() }
      if (result.error) {
        signal.throwIfAborted()
        onIssue?.(performance.now() >= expires || !category ? 'deadline' : category)
        return
      }
      try {
        if (vm.typeof(result.value) !== 'string') { onIssue?.('non-json'); return }
        const serialized = vm.getString(result.value)
        if (serialized.length > 4096) { onIssue?.('output-limit'); return }
        const actual = JSON.parse(serialized)
        results.push({ passed: serialized === JSON.stringify(value), actual })
      } catch { onIssue?.('serialization'); return } finally { result.value.dispose() }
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
