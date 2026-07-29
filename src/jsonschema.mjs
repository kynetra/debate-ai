/**
 * The subset of JSON Schema draft-07 that turn.model.json actually uses.
 *
 * Vendored rather than depended on: the plugin has to run with nothing but
 * node, no `npm install`, no lockfile, no supply chain. If the schemas ever
 * outgrow this, that is a signal the schemas got too clever.
 */

const TYPES = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
}

/** @returns {string[]} human-readable errors; empty means valid. */
export function validate(value, schema, path = '') {
  const errors = []
  check(value, schema, path || '(root)', errors)
  return errors
}

function check(value, schema, path, errors) {
  if (!schema || typeof schema !== 'object') return

  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!allowed.some((t) => TYPES[t]?.(value))) {
      errors.push(`${path}: expected ${allowed.join('|')}, got ${describe(value)}`)
      return // every later rule assumes the type held
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: expected one of ${schema.enum.map((e) => `'${e}'`).join(', ')}, got ${describe(value)}`)
  }

  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength)
      errors.push(`${path}: must not be empty`)
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      errors.push(`${path}: '${value}' does not match ${schema.pattern}`)
  }

  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum)
      errors.push(`${path}: ${value} is below the minimum of ${schema.minimum}`)
    if (schema.maximum != null && value > schema.maximum)
      errors.push(`${path}: ${value} is above the maximum of ${schema.maximum}`)
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => check(item, schema.items, `${path}[${i}]`, errors))
  }

  if (TYPES.object(value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}: missing required property '${key}'`)
    }
    const properties = schema.properties ?? {}
    for (const [key, sub] of Object.entries(value)) {
      if (properties[key]) {
        check(sub, properties[key], `${path}.${key}`, errors)
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property '${key}'`)
      } else if (TYPES.object(schema.additionalProperties)) {
        check(sub, schema.additionalProperties, `${path}.${key}`, errors)
      }
    }
  }
}

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'string') return `'${value.length > 30 ? value.slice(0, 30) + '…' : value}'`
  return typeof value === 'object' ? 'object' : String(value)
}

/** Fills in `default` for absent properties. Applied before validation. */
export function applyDefaults(value, schema) {
  if (!TYPES.object(value) || !schema.properties) return value
  const out = { ...value }
  for (const [key, sub] of Object.entries(schema.properties)) {
    if (!(key in out) && 'default' in sub) out[key] = structuredClone(sub.default)
  }
  return out
}
