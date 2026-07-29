import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validate as validateSchema, applyDefaults } from './jsonschema.mjs'

const TURN_SCHEMA = JSON.parse(
  readFileSync(fileURLToPath(new URL('../schema/turn.model.json', import.meta.url)), 'utf8')
)

/**
 * What each evidence policy demands before an objection may carry the weight of
 * a blocker. `external` is the one that matters most: naming an organization
 * that runs the alternative in production is what separates a verifiable
 * argument from a recital of best practices.
 */
export const EVIDENCE_POLICIES = {
  external: {
    fields: ['evidence_url', 'real_world_use'],
    describe: 'a verifiable source and someone running it in production',
  },
  local: {
    fields: ['location', 'failure_scenario'],
    describe: 'a file:line inside the subject and a concrete failure scenario',
  },
  both: {
    anyOf: [
      ['evidence_url', 'real_world_use'],
      ['location', 'failure_scenario'],
    ],
    describe: 'either external evidence or a located failure in the subject',
  },
}

// `:42`, `:42-50`, and the `:L42` / `:line 42` forms models reach for anyway.
// Rejecting a line number over its prefix costs a whole retry call and teaches
// nothing, so the shapes are accepted and normalized instead.
const LOCATION = /^([^\s:]+?)(?::(?:[Ll](?:ine)?\s*)?(\d+(?:-\d+)?))?$/

/**
 * `path/to/file.ext:42`, `file.md:10-14`, or just `file.md`.
 *
 * The line number is optional because a `text:` subject has no lines to point
 * at. The path still has to look like a path -- a prose fragment such as
 * "somewhere in the payments module" is not a location, and accepting it would
 * turn the `local` policy back into the hand-waving it exists to stop.
 */
function looksLikeLocation(text) {
  return normalizeLocation(text) !== null
}

/** @returns {string|null} `path:line` in canonical form, or null if it is not a location */
export function normalizeLocation(text) {
  const match = LOCATION.exec(text ?? '')
  if (!match || !/[./\\]/.test(match[1])) return null
  return match[2] ? `${match[1]}:${match[2]}` : match[1]
}

/**
 * Strips backticks and quotes a model wrapped around an identifier.
 *
 * Earned from a real run: the prompt listed criterion keys as `` `key` `` for
 * readability and the model copied them verbatim, backticks included, so every
 * score was rejected over formatting. The prompt no longer decorates them, and
 * this forgives it anyway -- the alternative is burning a call to punish a
 * cosmetic mistake.
 */
export function undecorate(key) {
  return String(key).replace(/^[`'"\s]+|[`'"\s]+$/g, '')
}

export class TurnRejected extends Error {
  constructor(errors) {
    super(`turn rejected:\n  ${errors.join('\n  ')}`)
    this.name = 'TurnRejected'
    this.errors = errors
  }
}

/**
 * Accepts a raw model payload and returns the turn as it will be stored.
 *
 * `round`, `author`, `seq` and every objection id are stamped here, never taken
 * from the model. A participant must not be able to claim a round it is not in,
 * and an id the model invents will not survive to the turn where it has to
 * reference it -- the engine numbers them and hands the numbered list back in
 * the next prompt.
 *
 * @throws {TurnRejected} when the payload cannot be stored at all
 */
export function acceptTurn(payload, meta) {
  const { author, round, seq, evidence_policy, criteria = [], candidates = [] } = meta

  if (!EVIDENCE_POLICIES[evidence_policy])
    throw new Error(`unknown evidence policy '${evidence_policy}'`)

  const turn = applyDefaults(strip(payload), TURN_SCHEMA)
  const errors = validateSchema(turn, TURN_SCHEMA)

  if (turn.role === 'proposal' && !turn.proposal?.trim())
    errors.push("(root): role is 'proposal' but no `proposal` text was given")

  errors.push(...checkScores(turn.scores, criteria, candidates))
  errors.push(...checkLocations(turn.objections, evidence_policy))

  if (errors.length > 0) throw new TurnRejected(errors)

  const stamped = {
    seq,
    round,
    author,
    role: turn.role,
    verdict: turn.verdict,
    summary: turn.summary,
    ...(turn.proposal ? { proposal: turn.proposal } : {}),
    objections: turn.objections.map((objection, i) =>
      admit(objection, `${author}-r${round}-${String(i + 1).padStart(2, '0')}`, evidence_policy)
    ),
    objection_updates: turn.objection_updates,
    concessions: turn.concessions,
    scores: turn.scores ?? {},
    constraint_violations: turn.constraint_violations,
    open_questions: turn.open_questions,
    ...(turn.criteria_challenge ? { criteria_challenge: turn.criteria_challenge } : {}),
  }

  return stamped
}

/**
 * Drops the fields the engine owns before validating.
 *
 * A model volunteering `id` on an objection or `round` at the root is expected,
 * not misbehaviour -- both are natural things to write. Rejecting the whole
 * turn over it would burn a call to teach the model nothing. They are discarded
 * silently because the engine is about to stamp its own, and nothing the model
 * put there could have been authoritative anyway.
 */
function strip(payload) {
  const { round, author, seq, ...rest } = payload
  if (Array.isArray(rest.objections)) {
    rest.objections = rest.objections.map(({ id, demoted_by_validator, ...objection }) => ({
      ...objection,
      ...(objection.location ? { location: normalizeLocation(objection.location) ?? objection.location } : {}),
    }))
  }
  if (rest.scores && typeof rest.scores === 'object') {
    rest.scores = Object.fromEntries(
      Object.entries(rest.scores).map(([candidate, perCriterion]) => [
        undecorate(candidate),
        perCriterion && typeof perCriterion === 'object'
          ? Object.fromEntries(Object.entries(perCriterion).map(([k, v]) => [undecorate(k), v]))
          : perCriterion,
      ])
    )
  }
  return rest
}

/**
 * Admission is applied here, not asked for in a prompt. A blocker that fails
 * the policy is not rejected -- it is demoted to `minor` and marked, so the
 * argument survives in the record while losing the power to stop the decision.
 * Nobody blocks with rhetoric.
 */
function admit(objection, id, policyName) {
  const stamped = { ...objection, id, demoted_by_validator: false }
  if (objection.severity !== 'blocker') return stamped

  const policy = EVIDENCE_POLICIES[policyName]
  const missing = []

  if (!objection.alternative?.trim()) missing.push('alternative')

  if (policy.anyOf) {
    const satisfied = policy.anyOf.some((group) => group.every((f) => objection[f]?.trim()))
    if (!satisfied) missing.push(policy.anyOf.map((g) => g.join('+')).join(' or '))
  } else {
    missing.push(...policy.fields.filter((f) => !objection[f]?.trim()))
  }

  if (missing.length === 0) return stamped

  return {
    ...stamped,
    severity: 'minor',
    demoted_by_validator: true,
    demotion_reason: `raised as blocker without ${missing.join(', ')}; the '${policyName}' policy requires ${policy.describe}`,
    original_severity: 'blocker',
  }
}

function checkScores(scores, criteria, candidates) {
  if (!scores) return []
  const errors = []
  const validKeys = new Set(criteria.map((c) => c.key))
  const validCandidates = new Set(candidates)

  // One error per candidate, listing every bad key once. The naive version
  // emitted the full "the frozen criteria are: …" list per offending key, which
  // in a real run produced 2.5KB of near-identical text -- and since rejections
  // are echoed back in the repair prompt, that bloat is what pushed the next
  // attempt past the command-line limit. Verbose errors are not free.
  for (const [candidate, perCriterion] of Object.entries(scores)) {
    if (validCandidates.size > 0 && !validCandidates.has(candidate)) {
      errors.push(
        `scores: unknown candidate '${candidate}' (expected: ${[...validCandidates].join(', ')})`
      )
      continue
    }
    const unknown = Object.keys(perCriterion).filter((key) => !validKeys.has(key))
    if (unknown.length > 0)
      errors.push(
        `scores.${candidate}: unknown criterion key(s) ${unknown.map((k) => `'${k}'`).join(', ')}. ` +
          `Use exactly: ${[...validKeys].join(', ')}`
      )

    const absent = [...validKeys].filter((k) => perCriterion[k] == null)
    if (absent.length > 0 && absent.length < validKeys.size)
      errors.push(`scores.${candidate}: partial scorecard, missing ${absent.join(', ')}`)
  }
  return errors
}

function checkLocations(objections, policyName) {
  if (policyName === 'external') return []
  return (objections ?? [])
    .filter((o) => o.location && !looksLikeLocation(o.location))
    .map((o) => `objection location '${o.location}' must look like path/to/file.ext:42 (the :line is optional)`)
}
