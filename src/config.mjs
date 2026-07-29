import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Defaults -> debate.config.json -> environment -> CLI flags.
 * Later wins. Every knob is overridable; none is required to run.
 */
export const DEFAULTS = {
  home: '.debate',
  provider: 'agy',
  model: 'gemini-3.1-pro-high',
  effort: 'high',
  timeout: '5m',
  max_rounds: 3,
  budget: 6,
  /** Repair attempts per call when the provider returns something unusable. */
  max_repairs: 1,
  /** 'auto' reads the language of context.md. */
  output_language: 'auto',
  /**
   * The subject travels inside every prompt, and a prompt has to fit in one
   * command-line argument. These are deliberately well under that ceiling so
   * `init` refuses early with advice rather than letting a debate start and then
   * making every round impossible -- which is what the previous 80KB allowed: a
   * 48KB diff passed init and then no turn could ever be built.
   *
   * Truncating the subject instead was the wrong fix. A critic reviewing half a
   * diff while the record says it reviewed all of it is worse than a refusal.
   */
  subject_max_bytes: 16_000,
  subject_max_lines: 600,
}

const ENV_MAP = {
  DEBATE_HOME: ['home', String],
  DEBATE_PROVIDER: ['provider', String],
  DEBATE_MODEL: ['model', String],
  DEBATE_EFFORT: ['effort', String],
  DEBATE_TIMEOUT: ['timeout', String],
  DEBATE_MAX_ROUNDS: ['max_rounds', Number],
  DEBATE_BUDGET: ['budget', Number],
  DEBATE_LANG: ['output_language', String],
}

const KNOWN = new Set(Object.keys(DEFAULTS))

export function loadConfig(cwd = process.cwd(), overrides = {}, env = process.env) {
  const config = { ...DEFAULTS }

  const file = resolve(cwd, 'debate.config.json')
  if (existsSync(file)) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      throw new Error(`debate.config.json is not valid JSON: ${err.message}`)
    }
    for (const [key, value] of Object.entries(parsed)) {
      // Unknown keys are almost always typos, and a silently ignored typo in a
      // budget or a round cap is exactly the kind of thing you notice too late.
      if (!KNOWN.has(key)) throw new Error(`debate.config.json: unknown key '${key}'`)
      config[key] = value
    }
  }

  for (const [name, [key, cast]] of Object.entries(ENV_MAP)) {
    if (env[name] != null && env[name] !== '') config[key] = cast(env[name])
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) config[key] = value
  }

  validate(config)
  return config
}

function validate(config) {
  if (!Number.isInteger(config.max_rounds) || config.max_rounds < 1)
    throw new Error(`max_rounds must be a positive integer, got ${config.max_rounds}`)
  if (!Number.isInteger(config.budget) || config.budget < 1)
    throw new Error(`budget must be a positive integer, got ${config.budget}`)
  if (!['auto', 'es', 'en'].includes(config.output_language))
    throw new Error(`output_language must be auto|es|en, got '${config.output_language}'`)
  if (!/^\d+[smh]$/.test(config.timeout))
    throw new Error(`timeout must look like 90s, 5m or 1h, got '${config.timeout}'`)
}
