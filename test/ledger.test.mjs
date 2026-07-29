import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fold, converge, AUTHOR, CRITIC } from '../src/ledger.mjs'

const CRITERIA = [
  { key: 'reversibility', label: 'Reversibility', weight: 60 },
  { key: 'blast-radius', label: 'Blast radius', weight: 40 },
]

const turn = (seq, author, over = {}) => ({
  seq,
  round: over.round ?? seq,
  author,
  role: 'critique',
  verdict: 'disagree',
  summary: 's',
  objections: [],
  objection_updates: [],
  constraint_violations: [],
  ...over,
})

const blocker = (id, over = {}) => ({
  id,
  claim: 'the outbox poller will not survive the validation spike',
  severity: 'blocker',
  alternative: 'CDC over the WAL',
  ...over,
})

test('an objection nobody updates stays open, and the run cannot converge', () => {
  // The bug this whole design exists to avoid: in the original sketch nothing
  // ever wrote `resolved: true`, so the gate could never report agreement.
  const ledger = fold([
    turn(1, CRITIC, { objections: [blocker('critic-r1-01')] }),
    turn(2, AUTHOR, { verdict: 'agree' }),
    turn(3, CRITIC, { verdict: 'agree' }),
  ])

  assert.equal(ledger.openBlockers.length, 1)
  assert.equal(converge(ledger).status, 'escalated')
})

test('the author of an objection can close it, and then the run converges', () => {
  const ledger = fold([
    turn(1, CRITIC, { objections: [blocker('critic-r1-01')] }),
    turn(2, AUTHOR, { verdict: 'partial' }),
    turn(3, CRITIC, {
      verdict: 'agree',
      objection_updates: [{ id: 'critic-r1-01', resolved: true, note: 'the rebuttal holds' }],
    }),
    turn(4, AUTHOR, { verdict: 'agree' }),
  ])

  assert.equal(ledger.openBlockers.length, 0)
  assert.equal(ledger.objections[0].resolution_note, 'the rebuttal holds')
  assert.equal(ledger.objections[0].resolved_round, 3)
  assert.equal(converge(ledger).status, 'agreed')
})

test('closing someone else’s objection is discarded by the fold', () => {
  // Not enforced by asking the model nicely: the update is simply not applied.
  const ledger = fold([
    turn(1, CRITIC, { objections: [blocker('critic-r1-01')] }),
    turn(2, AUTHOR, {
      verdict: 'agree',
      objection_updates: [{ id: 'critic-r1-01', resolved: true, note: 'I say it is fine' }],
    }),
    turn(3, CRITIC, { verdict: 'agree' }),
  ])

  assert.equal(ledger.openBlockers.length, 1, 'the blocker must survive the self-serving close')
  assert.equal(ledger.discardedUpdates.length, 1)
  assert.equal(ledger.discardedUpdates[0].reason, 'not_the_author')
  assert.equal(converge(ledger).status, 'escalated')
})

test('an update to an id that was never raised is discarded', () => {
  const ledger = fold([turn(1, CRITIC, {
    verdict: 'agree',
    objection_updates: [{ id: 'critic-r9-99', resolved: true, note: 'phantom' }],
  })])

  assert.equal(ledger.discardedUpdates[0].reason, 'unknown_id')
})

test('a violated constraint becomes a blocker that cannot be demoted', () => {
  const ledger = fold([
    turn(1, CRITIC, {
      verdict: 'disagree',
      constraint_violations: [
        { constraint: 'PCI-DSS SAQ-A', candidate: 'author_proposal', explanation: 'card data hits our servers' },
      ],
    }),
  ])

  const [objection] = ledger.objections
  assert.equal(objection.severity, 'blocker')
  assert.equal(objection.immune_to_demotion, true)
  assert.equal(objection.from_constraint, 'PCI-DSS SAQ-A')
})

test('convergence needs all three conditions, and says which one failed', () => {
  const bothAgree = fold([turn(1, AUTHOR, { verdict: 'agree' }), turn(2, CRITIC, { verdict: 'agree' })])
  assert.equal(converge(bothAgree).status, 'agreed')

  const onlyOne = fold([turn(1, AUTHOR, { verdict: 'agree' }), turn(2, CRITIC, { verdict: 'partial' })])
  const result = converge(onlyOne)
  assert.equal(result.status, 'escalated')
  assert.match(result.reasons[0], /critic's last verdict is 'partial'/)
})

test('a missing side is escalated, never silently agreed', () => {
  const ledger = fold([turn(1, AUTHOR, { verdict: 'agree' })])
  const result = converge(ledger)
  assert.equal(result.status, 'escalated')
  assert.match(result.reasons.join(' '), /missing/)
})

test('the last verdict wins, not the verdict at the highest round number', () => {
  const ledger = fold([
    turn(1, AUTHOR, { verdict: 'disagree' }),
    turn(2, CRITIC, { verdict: 'agree' }),
    turn(3, AUTHOR, { verdict: 'agree' }),
  ])
  assert.deepEqual(ledger.lastVerdicts, { author: 'agree', critic: 'agree' })
  assert.equal(converge(ledger).status, 'agreed')
})

test('a criteria challenge aborts instead of folding into the debate', () => {
  const ledger = fold([
    turn(1, CRITIC, { criteria_challenge: { reason: 'PCI is absent', missing: 'compliance' } }),
  ])
  assert.equal(converge(ledger).status, 'criteria_rejected')
})

test('weighted totals are 0..100 and the widest gap is located by criterion', () => {
  const ledger = fold(
    [
      turn(1, AUTHOR, { scores: { author_proposal: { reversibility: 9, 'blast-radius': 8 } } }),
      turn(2, CRITIC, { scores: { author_proposal: { reversibility: 3, 'blast-radius': 7 } } }),
    ],
    { criteria: CRITERIA }
  )

  const board = ledger.scores.author_proposal
  assert.equal(board.author_total, 86) // (9*60 + 8*40) / 10
  assert.equal(board.critic_total, 46) // (3*60 + 7*40) / 10
  assert.equal(board.widest_gap.key, 'reversibility')
  assert.equal(board.widest_gap.delta, 6)
})

test('a partial scorecard produces no total rather than a misleading one', () => {
  const ledger = fold([turn(1, AUTHOR, { scores: { author_proposal: { reversibility: 9 } } })], {
    criteria: CRITERIA,
  })
  assert.equal(ledger.scores.author_proposal.author_total, null)
})

test('later scores supersede earlier ones', () => {
  const ledger = fold(
    [
      turn(1, AUTHOR, { scores: { author_proposal: { reversibility: 2, 'blast-radius': 2 } } }),
      turn(3, AUTHOR, { scores: { author_proposal: { reversibility: 10, 'blast-radius': 10 } } }),
    ],
    { criteria: CRITERIA }
  )
  assert.equal(ledger.scores.author_proposal.author_total, 100)
})

test('turns are folded by seq, not by array order', () => {
  const ledger = fold([
    turn(3, CRITIC, {
      verdict: 'agree',
      objection_updates: [{ id: 'critic-r1-01', resolved: true, note: 'ok' }],
    }),
    turn(1, CRITIC, { objections: [blocker('critic-r1-01')] }),
  ])
  assert.equal(ledger.openBlockers.length, 0)
})
