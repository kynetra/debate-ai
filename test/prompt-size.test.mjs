import { test } from 'node:test'
import assert from 'node:assert/strict'
import { critiquePrompt } from '../src/prompts.mjs'
import { acceptTurn } from '../src/validate.mjs'

/**
 * Regressions from the first real `produce` debate run against a live provider.
 * Every one of these cost either a wasted call or a dead run.
 */

const CRITERIA = [
  { key: 'correctness', label: 'Correctness', weight: 60 },
  { key: 'effort', label: 'Effort', weight: 40 },
]

const bigProposal = (tag) => `## ${tag}\n\n${'Lorem ipsum dolor sit amet. '.repeat(600)}`

const turn = (seq, author, over = {}) => ({
  seq,
  round: over.round ?? seq,
  author,
  role: 'proposal',
  verdict: 'disagree',
  summary: `summary ${seq}`,
  objections: [],
  objection_updates: [],
  concessions: [],
  ...over,
})

const promptInput = (turns) => ({
  context: '## Criteria (sum to 100)\n\n- Correctness 60\n- Effort 40\n',
  subject: 'a subject',
  criteria: CRITERIA,
  constraints: ['must be free'],
  candidates: ['author_proposal', 'critic_proposal'],
  evidence_policy: 'both',
  language: 'es',
  round: 2,
  maxRounds: 3,
  turns,
  openObjections: [],
  shape: 'produce',
})

test('the prompt fits in a command-line argument by dropping superseded proposals', () => {
  // `agy --print` takes the prompt as an argv element and Windows caps the whole
  // command line at 32767 characters. A round-2 prompt carrying every proposal
  // in full died with ENAMETOOLONG.
  const turns = [
    turn(1, 'critic', { proposal: bigProposal('critic r0') }),
    turn(2, 'author', { proposal: bigProposal('author r0') }),
    turn(3, 'critic', { role: 'critique', round: 1 }),
    turn(4, 'author', { role: 'rebuttal', round: 1, proposal: bigProposal('author r1 amended') }),
  ]

  const prompt = critiquePrompt(promptInput(turns))

  assert.ok(prompt.length < 26_000, `prompt was ${prompt.length} characters`)
  assert.match(prompt, /author r1 amended/, 'the current proposal must survive')
  assert.match(prompt, /critic r0/, "the critic's only proposal must survive")
  assert.doesNotMatch(prompt, /author r0/, 'the superseded draft must be dropped')
  assert.match(prompt, /superseded by a later one/, 'and its absence must be explained')
})

test('an unshrinkable prompt fails with a message that says what to do', () => {
  const enormous = Array.from({ length: 12 }, (_, i) =>
    turn(i + 1, i % 2 ? 'author' : 'critic', { proposal: bigProposal(`p${i}`) })
  )
  const input = { ...promptInput(enormous), subject: 'x'.repeat(60_000) }

  assert.throws(
    () => critiquePrompt(input),
    (err) => /will not fit in a command-line argument/.test(err.message) && /narrower/.test(err.message)
  )
})

test('criterion keys wrapped in backticks are accepted, not rejected', () => {
  // The prompt used to print keys as `key` for readability and the model copied
  // the backticks, so every score was refused over formatting alone.
  const turn = acceptTurn(
    {
      role: 'critique',
      verdict: 'partial',
      summary: 's',
      scores: { '`author_proposal`': { '`correctness`': 7, '`effort`': 5 } },
    },
    {
      author: 'critic',
      round: 2,
      seq: 3,
      evidence_policy: 'both',
      criteria: CRITERIA,
      candidates: ['author_proposal', 'critic_proposal'],
    }
  )

  assert.deepEqual(turn.scores, { author_proposal: { correctness: 7, effort: 5 } })
})

test('the prompt no longer decorates criterion keys', () => {
  const prompt = critiquePrompt(promptInput([turn(1, 'critic', { proposal: 'p' })]))
  assert.doesNotMatch(prompt, /`correctness`/, 'a decorated key is what the model copies back')
  assert.match(prompt, /- correctness — Correctness \(weight 60\)/)
})

test('a diff subject warns that unchanged context is absent', () => {
  // From a real code review: the critic objected that a helper was used "without
  // verification that it is declared". It could not verify -- the declaration was
  // pre-existing, so it appeared nowhere in the diff. Without saying so, every
  // pre-existing symbol looks undefined and costs the debate a round.
  const forDiff = critiquePrompt({ ...promptInput([turn(1, 'critic', { proposal: 'p' })]), sourceKind: 'diff' })
  assert.match(forDiff, /ONLY the lines that changed/)
  assert.match(forDiff, /open the file and check before claiming/)
  assert.match(forDiff, /far more likely to be pre-existing than missing/)

  const forText = critiquePrompt({ ...promptInput([turn(1, 'critic', { proposal: 'p' })]), sourceKind: 'text' })
  assert.doesNotMatch(forText, /lines that changed/, 'the caveat is meaningless for a text subject')
})

test('a location written as :L160 is accepted and normalized', () => {
  const turn = acceptTurn(
    {
      role: 'critique',
      verdict: 'disagree',
      summary: 's',
      objections: [
        {
          claim: 'c',
          severity: 'blocker',
          alternative: 'a',
          location: 'statement.md:L160',
          failure_scenario: 'f',
        },
      ],
    },
    {
      author: 'critic',
      round: 1,
      seq: 1,
      evidence_policy: 'local',
      criteria: CRITERIA,
      candidates: ['subject'],
    }
  )

  assert.equal(turn.objections[0].location, 'statement.md:160')
  assert.equal(turn.objections[0].severity, 'blocker', 'a prefix must not cost the blocker')
})

test('unknown criterion keys produce one compact error, not one per key', () => {
  // The verbose version repeated the full valid-key list per bad key. Rejections
  // are echoed into the repair prompt, so that bloat pushed the retry over the
  // command-line limit and it failed for an unrelated reason.
  try {
    acceptTurn(
      {
        role: 'critique',
        verdict: 'partial',
        summary: 's',
        scores: { author_proposal: { nope: 1, alsoNope: 2, stillNope: 3 } },
      },
      {
        author: 'critic',
        round: 1,
        seq: 1,
        evidence_policy: 'both',
        criteria: CRITERIA,
        candidates: ['author_proposal'],
      }
    )
    assert.fail('should have been rejected')
  } catch (err) {
    const aboutKeys = err.errors.filter((e) => /unknown criterion key/.test(e))
    assert.equal(aboutKeys.length, 1, `got ${aboutKeys.length} errors: ${err.errors.join(' | ')}`)
    assert.match(aboutKeys[0], /'nope', 'alsoNope', 'stillNope'/)
    assert.ok(err.message.length < 600, `the error block is ${err.message.length} characters`)
  }
})
