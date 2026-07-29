import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTimeline } from '../src/timeline.mjs'
import { describeNotes, LABELS_FOR } from '../src/render.mjs'

const codes = (entry) => entry.notes.map((n) => n.code)
const note = (entry, code) => entry.notes.find((n) => n.code === code)

const at = (seconds) => new Date(Date.UTC(2026, 6, 29, 12, 0, seconds)).toISOString()

const BUS = [
  { ts: at(0), event: 'init', source: 'text:offline sync' },
  { ts: at(17), event: 'freeze' },
  { ts: at(50), event: 'blind', author: 'critic' },
  { ts: at(64), event: 'submit', author: 'author' },
  { ts: at(133), event: 'turn_rejected', attempt: 0, detail: ['bad key'] },
  { ts: at(150), event: 'turn', author: 'critic' },
  { ts: at(299), event: 'submit', author: 'author' },
  { ts: at(3600), event: 'close', status: 'agreed' },
]

const TURNS = [
  { seq: 1, round: 0, author: 'critic', role: 'proposal', verdict: 'disagree', proposal: 'p' },
  { seq: 2, round: 0, author: 'author', role: 'proposal', verdict: 'disagree', proposal: 'p' },
  {
    seq: 3,
    round: 1,
    author: 'critic',
    role: 'critique',
    verdict: 'partial',
    objections: [
      { id: 'critic-r1-01', severity: 'major' },
      { id: 'critic-r1-02', severity: 'minor', demoted_by_validator: true },
    ],
    concessions: ['fair point'],
  },
  {
    seq: 4,
    round: 1,
    author: 'author',
    role: 'rebuttal',
    verdict: 'agree',
    objection_updates: [
      { id: 'author-r1-01', resolved: true, note: 'answered' },
      { id: 'author-r1-02', resolved: false, note: 'still stands' },
    ],
  },
]

test('the chronology never names a model, only roles', () => {
  // The counterpart is a configurable adapter. A chronology that said "Gemini"
  // would be wrong the first time somebody swapped it.
  const timeline = buildTimeline(BUS, TURNS)
  const actors = [...new Set(timeline.map((e) => e.actor))]
  assert.deepEqual(actors.filter(Boolean).sort(), ['author', 'critic'])
  assert.ok(actors.includes(null), 'engine-driven steps have no actor')

  const text = JSON.stringify(timeline)
  for (const name of ['gemini', 'claude', 'gpt', 'opus', 'agy']) {
    assert.doesNotMatch(text.toLowerCase(), new RegExp(name), `leaked the name '${name}'`)
  }
})

test('elapsed time is measured from the first event', () => {
  const timeline = buildTimeline(BUS, TURNS)
  assert.equal(timeline[0].elapsed, '0:00')
  assert.equal(timeline[1].elapsed, '0:17')
  assert.equal(timeline[3].elapsed, '1:04')
  assert.equal(timeline.at(-1).elapsed, '1h00')
})

test('turn detail is joined onto the right event', () => {
  const timeline = buildTimeline(BUS, TURNS)

  const blind = timeline.find((e) => e.event === 'blind')
  assert.equal(blind.actor, 'critic')
  assert.equal(blind.round, 0)
  assert.deepEqual(codes(blind), ['blind_sealed'])

  const unseal = timeline.find((e) => e.event === 'submit')
  assert.ok(codes(unseal).includes('unsealed'))

  const critique = timeline.find((e) => e.role === 'critique')
  assert.equal(critique.verdict, 'partial')
  assert.deepEqual(note(critique, 'raised'), { code: 'raised', count: 2, demoted: 1 })
  assert.deepEqual(note(critique, 'conceded'), { code: 'conceded', count: 1 })
})

test('notes are data, so the document can render them in either language', () => {
  // The chronology lands in a document whose language is configurable. Wording
  // that lived in the timeline module produced English prose under Spanish
  // headings.
  const critique = buildTimeline(BUS, TURNS).find((e) => e.role === 'critique')

  assert.match(describeNotes(critique.notes, LABELS_FOR('en')), /raised 2 objection\(s\), 1 demoted/)
  assert.match(describeNotes(critique.notes, LABELS_FOR('es')), /levantó 2 objeción\(es\), 1 degradada/)
})

test('closing and keeping objections open are both reported', () => {
  const rebuttal = buildTimeline(BUS, TURNS).find((e) => e.role === 'rebuttal')
  assert.deepEqual(note(rebuttal, 'closed_objections').ids, ['author-r1-01'])
  assert.deepEqual(note(rebuttal, 'kept_open').ids, ['author-r1-02'])
})

test('the close outcome is read from status, not verdict', () => {
  // The bus writes the outcome under `status`; reading `verdict` rendered every
  // close as "unknown".
  const close = buildTimeline(BUS, TURNS).find((e) => e.event === 'close')
  assert.equal(close.verdict, 'agreed')
  assert.equal(note(close, 'closed').status, 'agreed')
})

test('failed attempts stay in the chronology', () => {
  // A record showing only the successful turns would read as if the debate had
  // gone smoothly, which is a quiet way of lying about how it was reached.
  const rejected = buildTimeline(BUS, TURNS).find((e) => e.event === 'turn_rejected')
  assert.ok(rejected, 'a rejected turn must be visible')
  assert.equal(note(rejected, 'rejected').attempt, 1)
})

test('a mismatched log degrades instead of misattributing turns', () => {
  const timeline = buildTimeline(BUS, TURNS.slice(0, 2))
  const critique = timeline.find((e) => e.event === 'turn')
  assert.equal(critique.role, null, 'rather than pin the wrong turn on the event')
  assert.equal(timeline.length, BUS.length, 'every event is still listed')
})

test('an empty log yields an empty chronology', () => {
  assert.deepEqual(buildTimeline([], []), [])
})
