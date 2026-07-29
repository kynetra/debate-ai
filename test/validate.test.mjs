import { test } from 'node:test'
import assert from 'node:assert/strict'
import { acceptTurn, TurnRejected } from '../src/validate.mjs'

const CRITERIA = [
  { key: 'reversibility', label: 'Reversibility', weight: 60 },
  { key: 'blast-radius', label: 'Blast radius', weight: 40 },
]

const meta = (over = {}) => ({
  author: 'critic',
  round: 1,
  seq: 1,
  evidence_policy: 'external',
  criteria: CRITERIA,
  candidates: ['author_proposal', 'critic_proposal'],
  ...over,
})

const payload = (over = {}) => ({
  role: 'critique',
  verdict: 'disagree',
  summary: 'The port does not model 3DS.',
  ...over,
})

const fullyEvidenced = {
  claim: 'polling at 500ms will not survive the validation spike',
  severity: 'blocker',
  alternative: 'CDC over the WAL with Debezium',
  evidence_url: 'https://example.org/postmortem',
  real_world_use: 'Shopify describes this in their 2024 postmortem',
}

test('a fully evidenced blocker keeps its severity', () => {
  const turn = acceptTurn(payload({ objections: [fullyEvidenced] }), meta())
  assert.equal(turn.objections[0].severity, 'blocker')
  assert.equal(turn.objections[0].demoted_by_validator, false)
})

test('a blocker without external evidence is demoted, not dropped', () => {
  // The argument survives in the record; only its power to stop the decision
  // is removed. Nobody blocks with rhetoric.
  const { evidence_url, ...noUrl } = fullyEvidenced
  const turn = acceptTurn(payload({ objections: [noUrl] }), meta())

  const objection = turn.objections[0]
  assert.equal(objection.severity, 'minor')
  assert.equal(objection.original_severity, 'blocker')
  assert.equal(objection.demoted_by_validator, true)
  assert.match(objection.demotion_reason, /evidence_url/)
  assert.equal(objection.claim, noUrl.claim, 'the claim itself must survive')
})

test('a blocker with no real_world_use is demoted', () => {
  const { real_world_use, ...anonymous } = fullyEvidenced
  const turn = acceptTurn(payload({ objections: [anonymous] }), meta())
  assert.equal(turn.objections[0].severity, 'minor')
})

test('non-blocker objections are never demoted', () => {
  const turn = acceptTurn(
    payload({ objections: [{ claim: 'naming', severity: 'minor', alternative: 'rename it' }] }),
    meta()
  )
  assert.equal(turn.objections[0].severity, 'minor')
  assert.equal(turn.objections[0].demoted_by_validator, false)
})

test('the local policy wants a located failure, not a blog post', () => {
  const codeReview = meta({ evidence_policy: 'local' })

  const withUrl = acceptTurn(payload({ objections: [fullyEvidenced] }), codeReview)
  assert.equal(withUrl.objections[0].severity, 'minor', 'external evidence does not satisfy `local`')

  const located = acceptTurn(
    payload({
      objections: [
        {
          claim: 'the retry loop never resets the backoff',
          severity: 'blocker',
          alternative: 'reset on success',
          location: 'src/Payments/RetryPolicy.cs:88',
          failure_scenario: 'after one transient 500, every later call waits the maximum delay',
        },
      ],
    }),
    codeReview
  )
  assert.equal(located.objections[0].severity, 'blocker')
})

test('a malformed location is rejected outright', () => {
  assert.throws(
    () =>
      acceptTurn(
        payload({
          objections: [
            {
              claim: 'x',
              severity: 'minor',
              alternative: 'y',
              location: 'somewhere in the payments module',
              failure_scenario: 'z',
            },
          ],
        }),
        meta({ evidence_policy: 'local' })
      ),
    (err) => err instanceof TurnRejected && /path\/to\/file/.test(err.message)
  )
})

test('the both policy accepts either kind of evidence', () => {
  const both = meta({ evidence_policy: 'both' })

  const external = acceptTurn(payload({ objections: [fullyEvidenced] }), both)
  assert.equal(external.objections[0].severity, 'blocker')

  const local = acceptTurn(
    payload({
      objections: [
        {
          claim: 'section 3 contradicts section 5',
          severity: 'blocker',
          alternative: 'drop the duplicate approval step',
          location: 'docs/proceso.md:41',
          failure_scenario: 'an operator following section 5 skips the approval section 3 demands',
        },
      ],
    }),
    both
  )
  assert.equal(local.objections[0].severity, 'blocker')

  const neither = acceptTurn(
    payload({ objections: [{ claim: 'feels wrong', severity: 'blocker', alternative: 'do better' }] }),
    both
  )
  assert.equal(neither.objections[0].severity, 'minor')
})

test('ids are stamped by the engine and any the model supplied is discarded', () => {
  const turn = acceptTurn(
    payload({
      objections: [
        { ...fullyEvidenced, id: 'async-and-currency-deficiency' },
        { ...fullyEvidenced, id: 'async-and-currency-deficiency' },
      ],
    }),
    meta({ author: 'critic', round: 2 })
  )
  assert.deepEqual(
    turn.objections.map((o) => o.id),
    ['critic-r2-01', 'critic-r2-02']
  )
})

test('round and author come from the engine, never from the payload', () => {
  const turn = acceptTurn(payload({ round: 99, author: 'author' }), meta({ round: 1, author: 'critic' }))
  assert.equal(turn.round, 1)
  assert.equal(turn.author, 'critic')
})

test('scores referencing a criterion that was never frozen are rejected', () => {
  assert.throws(
    () =>
      acceptTurn(
        payload({ scores: { author_proposal: { reversibility: 5, elegance: 9 } } }),
        meta()
      ),
    (err) => /unknown criterion key\(s\) 'elegance'/.test(err.message)
  )
})

test('a partial scorecard is rejected rather than silently weighted', () => {
  assert.throws(
    () => acceptTurn(payload({ scores: { author_proposal: { reversibility: 5 } } }), meta()),
    (err) => /partial scorecard/.test(err.message)
  )
})

test('scoring an unknown candidate is rejected', () => {
  assert.throws(
    () =>
      acceptTurn(
        payload({ scores: { some_other_design: { reversibility: 5, 'blast-radius': 5 } } }),
        meta()
      ),
    (err) => /unknown candidate/.test(err.message)
  )
})

test('a proposal turn must actually carry a proposal', () => {
  assert.throws(
    () => acceptTurn(payload({ role: 'proposal' }), meta()),
    (err) => /no `proposal` text/.test(err.message)
  )
})

test('a localized enum value is rejected -- structure stays canonical English', () => {
  assert.throws(
    () => acceptTurn(payload({ verdict: 'en desacuerdo' }), meta()),
    (err) => /expected one of 'agree', 'partial', 'disagree'/.test(err.message)
  )
})

test('an objection_update id must match the engine id format', () => {
  assert.throws(
    () =>
      acceptTurn(
        payload({ objection_updates: [{ id: 'OBJ-1', resolved: true, note: 'done' }] }),
        meta()
      ),
    (err) => /does not match/.test(err.message)
  )
})

test('the real agy payload from the smoke test is accepted as-is', () => {
  // Verbatim structured_output from gemini-3.1-pro-high, including the slug id
  // it invented and the Spanish prose alongside canonical English enums.
  const fromAgy = {
    verdict: 'disagree',
    summary:
      'La abstracción del puerto es inadecuada para un entorno backend moderno en .NET.',
    objections: [
      {
        id: 'async-and-currency-deficiency',
        claim: 'La firma es síncrona y carece del contexto de moneda.',
        severity: 'blocker',
        alternative: 'Redefinir el método como asíncrono e incluir el código de moneda ISO.',
        evidence_url: 'https://learn.microsoft.com/dotnet/csharp/asynchronous-programming/',
        real_world_use: 'Stripe.net y Adyen exponen únicamente APIs asíncronas',
      },
    ],
  }

  const turn = acceptTurn({ role: 'critique', ...fromAgy }, meta())
  assert.equal(turn.objections[0].id, 'critic-r1-01')
  assert.equal(turn.objections[0].severity, 'blocker')
  assert.match(turn.summary, /inadecuada/)
})
