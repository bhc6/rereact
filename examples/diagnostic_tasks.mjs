export const names = ['shift', 'expand', 'adjust', 'contract', 'invert', 'affine',
  'normalize', 'titlecase', 'shout', 'lowercase', 'left', 'right']
export const rules = [value => value + 9, value => 4 * value + 5, value => value - 7,
  value => 2 * value - 6, value => 3 - value, value => 7 * value - 3,
  value => value.trim().toLowerCase(), value => value.trim(), value => value.toUpperCase(),
  value => value.toLowerCase(), value => value.trimStart(), value => value.trimEnd()]
export const units = names.map((name, index) => ({ name, file: 'module' + (index % 4) + '.py',
  source: 'def ' + name + '(x):\n    return ' + (index < 6 ? 'x + 2' : 'x') }))
export const inputs = units.map((unit, index) => ({ ...unit, examples: (index < 6 ? [0, 2, 3] : [' aB ', 'CDx ', ' Cc'])
  .map(value => [value, rules[index](value)]) }))
