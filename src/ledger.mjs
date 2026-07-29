/**
 * The fold.
 *
 * Turns are immutable once written. The state of an objection is not a field
 * anyone overwrites -- it is derived by replaying every turn in order. That is
 * what makes "only the author can close their own objection" an algorithmic
 * fact rather than a request in a prompt: an update from anyone else is simply
 * not applied.
 *
 * It also removes the bug this design started from. In the original sketch,
 * `resolved: true` had to be written back into an earlier round's file, nobody
 * ever wrote it, and so the gate could never converge.
 */

export const AUTHOR = 'author'
export const CRITIC = 'critic'

/**
 * @param {Array} turns stored turns, each carrying engine-stamped
 *   `seq`, `round`, `author`, plus the model's payload
 * @param {{criteria?: Array, constraints?: Array}} context frozen yardstick
 */
export function fold(turns, context = {}) {
  const ordered = [...turns].sort((a, b) => a.seq - b.seq)
  const objections = new Map()
  const discardedUpdates = []

  for (const turn of ordered) {
    for (const objection of turn.objections ?? []) {
      // Ids are stamped by the engine on receipt, so a collision here means an
      // engine bug, not a misbehaving model. Fail loudly rather than merge.
      if (objections.has(objection.id))
        throw new Error(`duplicate objection id '${objection.id}' at seq ${turn.seq}`)
      objections.set(objection.id, {
        ...objection,
        author: turn.author,
        raised_round: turn.round,
        resolved: false,
        resolution_note: null,
        resolved_round: null,
      })
    }

    // A violated constraint is pass/fail, so it enters as a blocker that the
    // evidence policy cannot demote. Constraints are not tradeoffs.
    for (const [i, violation] of (turn.constraint_violations ?? []).entries()) {
      const id = `${turn.author}-r${turn.round}-c${String(i + 1).padStart(2, '0')}`
      objections.set(id, {
        id,
        author: turn.author,
        raised_round: turn.round,
        claim: violation.explanation,
        severity: 'blocker',
        alternative: null,
        from_constraint: violation.constraint,
        candidate: violation.candidate,
        immune_to_demotion: true,
        resolved: false,
        resolution_note: null,
        resolved_round: null,
      })
    }

    for (const update of turn.objection_updates ?? []) {
      const target = objections.get(update.id)
      if (!target) {
        discardedUpdates.push({ ...update, by: turn.author, seq: turn.seq, reason: 'unknown_id' })
        continue
      }
      if (target.author !== turn.author) {
        discardedUpdates.push({ ...update, by: turn.author, seq: turn.seq, reason: 'not_the_author' })
        continue
      }
      target.resolved = update.resolved
      target.resolution_note = update.note
      target.resolved_round = turn.round
    }
  }

  const all = [...objections.values()]
  const openBlockers = all.filter((o) => o.severity === 'blocker' && !o.resolved)

  return {
    objections: all,
    openBlockers,
    discardedUpdates,
    lastVerdicts: lastVerdicts(ordered),
    scores: scoreboard(ordered, context.criteria ?? []),
    criteriaChallenge: ordered.find((t) => t.criteria_challenge)?.criteria_challenge ?? null,
    counts: {
      total: all.length,
      resolved: all.filter((o) => o.resolved).length,
      demoted: all.filter((o) => o.demoted_by_validator).length,
      open_blockers: openBlockers.length,
    },
  }
}

/** The last verdict each side actually stated -- not the verdict at some round number. */
function lastVerdicts(ordered) {
  const out = { [AUTHOR]: null, [CRITIC]: null }
  for (const turn of ordered) {
    if (turn.verdict) out[turn.author] = turn.verdict
  }
  return out
}

/**
 * Weighted totals on a 0..100 scale, plus the per-criterion gap between the two
 * sides. The totals decide nothing; the gaps are the point. Where both sides
 * score the same candidate very differently, the disagreement is real and it is
 * located at a named criterion instead of buried in prose.
 */
function scoreboard(ordered, criteria) {
  if (criteria.length === 0) return {}

  const latest = { [AUTHOR]: {}, [CRITIC]: {} }
  for (const turn of ordered) {
    for (const [candidate, perCriterion] of Object.entries(turn.scores ?? {})) {
      latest[turn.author][candidate] = perCriterion
    }
  }

  const candidates = new Set([
    ...Object.keys(latest[AUTHOR]),
    ...Object.keys(latest[CRITIC]),
  ])

  const out = {}
  for (const candidate of candidates) {
    const perCriterion = {}
    for (const { key, label, weight } of criteria) {
      const a = latest[AUTHOR][candidate]?.[key] ?? null
      const c = latest[CRITIC][candidate]?.[key] ?? null
      perCriterion[key] = {
        label,
        weight,
        author: a,
        critic: c,
        delta: a != null && c != null ? Math.abs(a - c) : null,
      }
    }
    out[candidate] = {
      author_total: weightedTotal(latest[AUTHOR][candidate], criteria),
      critic_total: weightedTotal(latest[CRITIC][candidate], criteria),
      per_criterion: perCriterion,
      // Where the two sides are furthest apart. Read this first.
      widest_gap: widestGap(perCriterion),
    }
  }
  return out
}

function weightedTotal(scores, criteria) {
  if (!scores) return null
  let sum = 0
  for (const { key, weight } of criteria) {
    if (scores[key] == null) return null // a partial scorecard is not a score
    sum += scores[key] * weight
  }
  return Math.round(sum / 10) // 0..10 x weights summing to 100 -> 0..100
}

function widestGap(perCriterion) {
  let widest = null
  for (const [key, row] of Object.entries(perCriterion)) {
    if (row.delta == null) continue
    if (!widest || row.delta > widest.delta) widest = { key, ...row }
  }
  return widest && widest.delta > 0 ? widest : null
}

/**
 * Three conditions, all evaluated from artifacts on disk. Anything else is
 * `escalated`; there is deliberately no code path that produces silent
 * agreement.
 */
export function converge(ledger) {
  if (ledger.criteriaChallenge) {
    return { status: 'criteria_rejected', reasons: ['the frozen criteria were challenged'] }
  }

  const reasons = []
  if (ledger.lastVerdicts[AUTHOR] !== 'agree')
    reasons.push(`author's last verdict is '${ledger.lastVerdicts[AUTHOR] ?? 'missing'}'`)
  if (ledger.lastVerdicts[CRITIC] !== 'agree')
    reasons.push(`critic's last verdict is '${ledger.lastVerdicts[CRITIC] ?? 'missing'}'`)
  if (ledger.openBlockers.length > 0)
    reasons.push(`${ledger.openBlockers.length} unresolved blocker(s)`)

  return { status: reasons.length === 0 ? 'agreed' : 'escalated', reasons }
}
