export function matchesPairs(text, expected, ordered = false) {
  const rows = Object.entries(expected)
  const tokens = text.match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? []
  const known = new Set(rows.flat(2))
  const actual = tokens.filter(token => known.has(token) || /[0-9]/.test(token))
  if (actual.length !== rows.flat(2).length || /\b(?:wrong|incorrect|not|maybe|unknown|missing|invalid|unable|cannot)\b|错误|不确定|无法|未知/i.test(text)) return false
  const seen = new Set()
  for (let index = 0; index < actual.length;) {
    const key = actual[index]
    if (seen.has(key) || !Object.hasOwn(expected, key)) return false
    const values = [expected[key]].flat()
    if (values.some((item, offset) => item !== actual[index + offset + 1])) return false
    if (ordered && rows[seen.size][0] !== key) return false
    seen.add(key)
    index += values.length + 1
  }
  return true
}
