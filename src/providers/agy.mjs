import { spawnSync } from 'node:child_process'

/**
 * Antigravity CLI adapter.
 *
 * Verified against agy on Windows: print mode returns clean stdout, exits 0 and
 * needs no pseudo-terminal, so none of the `script -qec` workaround this design
 * originally carried survives here.
 *
 * `--mode plan` is not optional. A critic that can edit the thing it is
 * reviewing has stopped being a critic.
 *
 * `--json-schema` is best-effort, not a guarantee: in testing the model emitted
 * one object missing a required field and then a corrected one, and only the
 * corrected object reached `structured_output`. So the payload returned here is
 * still validated by the engine like any other input.
 */
export const name = 'agy'

export function check() {
  const result = spawnSync('agy', ['models'], { encoding: 'utf8' })
  if (result.error) return { ok: false, detail: `agy not found on PATH (${result.error.code})` }
  if (result.status !== 0) return { ok: false, detail: `'agy models' exited ${result.status}` }
  return { ok: true, models: result.stdout.split('\n').map((m) => m.trim()).filter(Boolean) }
}

/**
 * Windows caps an entire command line at 32767 characters, and `--print` needs
 * its value as an argv element -- it rejects an empty flag, so stdin is not an
 * option. Checked here so an oversized prompt reports what it is instead of
 * surfacing as a bare ENAMETOOLONG from spawn.
 */
const ARGV_LIMIT = 32_000

export function call({ prompt, schemaPath, config, repoDir }) {
  const args = [
    '--model', config.model,
    '--add-dir', repoDir,
    '--mode', 'plan',
    '--output-format', 'json',
    '--json-schema', schemaPath,
    '--effort', config.effort,
    '--print-timeout', config.timeout,
    '-p', prompt,
  ]

  const commandLength = args.reduce((n, a) => n + a.length + 3, 'agy'.length)
  if (commandLength > ARGV_LIMIT) {
    throw new ProviderError(
      `the command line would be ${commandLength} characters, over the ${ARGV_LIMIT} limit ` +
        `(the prompt alone is ${prompt.length}). agy --print cannot take the prompt on stdin, ` +
        `so the prompt has to be shortened.`,
      null,
      { reachedProvider: false }
    )
  }

  const result = spawnSync('agy', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })

  const raw = (result.stdout ?? '') + (result.stderr ? `\n[stderr]\n${result.stderr}` : '')

  // A spawn failure means the process never started, so no quota was spent.
  if (result.error)
    throw new ProviderError(`could not run agy: ${result.error.message}`, raw, {
      reachedProvider: false,
    })
  if (!result.stdout?.trim()) throw new ProviderError(`agy returned nothing (exit ${result.status})`, raw)

  let envelope
  try {
    envelope = JSON.parse(result.stdout)
  } catch {
    throw new ProviderError('agy did not return the JSON envelope --output-format json promises', raw)
  }

  if (envelope.status && envelope.status !== 'SUCCESS')
    throw new ProviderError(`agy reported status ${envelope.status}`, raw)

  const payload = envelope.structured_output ?? salvage(envelope.response)
  if (!payload) throw new ProviderError('no structured_output in the agy envelope', raw)

  return {
    payload,
    raw,
    usage: normalizeUsage(envelope.usage),
    conversation_id: envelope.conversation_id ?? null,
  }
}

/**
 * Last resort when the envelope has no structured_output. `response` can hold
 * several JSON objects in sequence -- the model's failed attempt followed by
 * its correction -- so the last complete one is the one to trust.
 */
function salvage(response) {
  if (typeof response !== 'string') return null
  const candidates = response
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'))
  for (const line of candidates.reverse()) {
    try {
      return JSON.parse(line)
    } catch {
      /* keep looking */
    }
  }
  return null
}

function normalizeUsage(usage) {
  if (!usage) return { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 }
  return {
    input_tokens: usage.input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    thinking_tokens: usage.thinking_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
  }
}

export class ProviderError extends Error {
  constructor(message, raw, { reachedProvider = true } = {}) {
    super(message)
    this.name = 'ProviderError'
    this.raw = raw
    /** False when the process never started, so the failure cost no quota. */
    this.reachedProvider = reachedProvider
  }
}
