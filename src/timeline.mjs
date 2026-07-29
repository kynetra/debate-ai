/**
 * Reconstructs the debate as a chronology.
 *
 * Everything here comes from `bus.jsonl` plus the turn files -- no new state.
 * The bus was always an append-only log with timestamps; this is what it was
 * for. Because it records failures too, the chronology shows a turn that was
 * rejected and retried instead of quietly presenting the successful attempt as
 * if it were the first.
 *
 * Participants are named by ROLE, never by model. The counterpart is a
 * configurable adapter, so a chronology that said "Gemini" would be wrong the
 * first time somebody swapped it.
 */

const TURN_EVENTS = new Set(['blind', 'submit', 'turn'])

/**
 * @param {Array} bus parsed bus.jsonl entries, in order
 * @param {Array} turns stored turns
 * Notes come out as `{code, ...params}` rather than sentences: the chronology is
 * rendered into a document whose language is configurable, so the wording has to
 * live with the other labels, not in here.
 *
 * @returns {Array<{elapsed: string, actor: string|null, event: string, role: string|null,
 *   verdict: string|null, round: number|null, notes: Array<{code: string}>}>}
 */
export function buildTimeline(bus, turns) {
  if (bus.length === 0) return []

  const t0 = Date.parse(bus[0].ts)
  const ordered = [...turns].sort((a, b) => a.seq - b.seq)

  // Turn-producing events appear in the bus in the same order the turns were
  // written, so they can be zipped. If the counts disagree -- a hand-edited
  // directory, a partial recovery -- enrichment is skipped rather than guessed.
  const turnEvents = bus.filter((e) => TURN_EVENTS.has(e.event))
  const canEnrich = turnEvents.length === ordered.length
  const hadBlind = bus.some((e) => e.event === 'blind')
  let cursor = 0

  return bus.map((entry) => {
    const base = {
      elapsed: elapsed(Date.parse(entry.ts) - t0),
      actor: entry.author ?? null,
      event: entry.event,
      role: null,
      verdict: entry.verdict ?? null,
      round: entry.round ?? null,
      notes: [],
    }

    if (entry.event === 'init') {
      base.notes.push({ code: 'subject', source: entry.source ?? null })
      return base
    }
    if (entry.event === 'freeze') {
      base.notes.push({ code: 'frozen' })
      return base
    }
    if (entry.event === 'turn_rejected') {
      base.notes.push({ code: 'rejected', attempt: (entry.attempt ?? 0) + 1 })
      return base
    }
    if (entry.event === 'provider_error') {
      base.notes.push({ code: 'provider_failed', attempt: (entry.attempt ?? 0) + 1 })
      return base
    }
    if (entry.event === 'close') {
      // The bus records the outcome under `status`; reading `verdict` here
      // silently rendered every close as "unknown".
      base.verdict = entry.status ?? entry.verdict ?? null
      base.notes.push({ code: 'closed', status: base.verdict })
      return base
    }

    if (!TURN_EVENTS.has(entry.event)) return base

    const turn = canEnrich ? ordered[cursor++] : null
    if (!turn) return base

    base.actor = turn.author
    base.role = turn.role
    base.round = turn.round
    base.verdict = turn.verdict
    if (entry.event === 'blind') base.notes.push({ code: 'blind_sealed' })
    if (entry.event === 'submit' && hadBlind && turn.round === 0) base.notes.push({ code: 'unsealed' })

    const raised = turn.objections?.length ?? 0
    const demoted = turn.objections?.filter((o) => o.demoted_by_validator).length ?? 0
    if (raised > 0) base.notes.push({ code: 'raised', count: raised, demoted })

    const closed = turn.objection_updates?.filter((u) => u.resolved) ?? []
    const kept = turn.objection_updates?.filter((u) => !u.resolved) ?? []
    if (closed.length > 0) base.notes.push({ code: 'closed_objections', ids: closed.map((u) => u.id) })
    if (kept.length > 0) base.notes.push({ code: 'kept_open', ids: kept.map((u) => u.id) })

    const conceded = turn.concessions?.length ?? 0
    if (conceded > 0) base.notes.push({ code: 'conceded', count: conceded })

    if (turn.criteria_challenge) base.notes.push({ code: 'criteria_challenged' })

    return base
  })
}

function elapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const total = Math.round(ms / 1000)
  if (total < 60) return `0:${String(total).padStart(2, '0')}`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}:${String(total % 60).padStart(2, '0')}`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`
}
