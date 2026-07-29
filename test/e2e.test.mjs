import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../bin/debate.mjs', import.meta.url))
const SLUG = 'payments'

const CONTEXT = `# Context

Card payments in a .NET backend, swappable gateway.

## Constraints (pass/fail)

- PCI-DSS SAQ-A

## Criteria (sum to 100)

- Second gateway cost   60
- Blast radius          40
`

const KEYS = { a: 'second-gateway-cost', b: 'blast-radius' }
const score = (a, b) => ({ [KEYS.a]: a, [KEYS.b]: b })

const CRITIC_BLIND = {
  role: 'proposal',
  verdict: 'disagree',
  summary: 'Model it as a PaymentIntent state machine.',
  proposal: '## Critic proposal\n\nIPaymentIntentGateway.',
  scores: { critic_proposal: score(8, 7) },
}

const CRITIC_CRITIQUE = {
  role: 'critique',
  verdict: 'disagree',
  summary: 'The port models neither 3DS nor idempotency.',
  objections: [
    {
      claim: 'Charge(amount, token) cannot express the 3DS interactive step.',
      severity: 'blocker',
      alternative: 'A PaymentIntent state machine with requires_action.',
      evidence_url: 'https://stripe.com/docs/payments/3d-secure',
      real_world_use: 'Stripe and Adyen both expose this flow in production',
    },
    {
      // No evidence: the engine must demote this one on its own.
      claim: 'It does not feel idiomatic.',
      severity: 'blocker',
      alternative: 'Something more idiomatic.',
    },
  ],
  scores: { author_proposal: score(3, 5), critic_proposal: score(8, 7) },
}

const CRITIC_CLOSES = {
  role: 'critique',
  verdict: 'agree',
  summary: 'The rebuttal adopts the state machine.',
  objection_updates: [{ id: 'critic-r1-01', resolved: true, note: 'answered' }],
  scores: { author_proposal: score(8, 7), critic_proposal: score(8, 7) },
}

const AUTHOR_PROPOSAL = {
  role: 'proposal',
  verdict: 'disagree',
  summary: 'A gateway port with one adapter per PSP.',
  proposal: '## Author proposal\n\nIPaymentGateway.',
  scores: { author_proposal: score(7, 6) },
}

const AUTHOR_AGREES = {
  role: 'verdict',
  verdict: 'agree',
  summary: 'We converge on PaymentIntent.',
  scores: { author_proposal: score(8, 7), critic_proposal: score(8, 7) },
}

function project(criticScript) {
  const dir = mkdtempSync(join(tmpdir(), 'debate-e2e-'))
  writeFileSync(join(dir, 'script.json'), JSON.stringify(criticScript))
  writeFileSync(join(dir, 'author-0.json'), JSON.stringify(AUTHOR_PROPOSAL))
  writeFileSync(join(dir, 'author-1.json'), JSON.stringify(AUTHOR_AGREES))
  return dir
}

function run(dir, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      DEBATE_PROVIDER: 'mock',
      DEBATE_MOCK_SCRIPT: join(dir, 'script.json'),
    },
  })
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' }
}

function start(dir) {
  const init = run(dir, ['init', '--slug', SLUG, '--shape', 'produce', '--source', 'text:payments'])
  assert.equal(init.code, 0, init.err)
  writeFileSync(join(dir, '.debate', SLUG, 'context.md'), CONTEXT)
  assert.equal(run(dir, ['freeze']).code, 0)
}

const roundsOf = (dir) => readdirSync(join(dir, '.debate', SLUG, 'rounds'))

test('produce: the critic proposes sealed, and nothing of it is readable until the author submits', () => {
  const dir = project([CRITIC_BLIND, CRITIC_CRITIQUE, CRITIC_CLOSES])
  try {
    start(dir)
    assert.equal(run(dir, ['blind']).code, 0)

    // Not just the turn: the raw provider output would give the proposal away
    // too, so nothing at all may be sitting in rounds/ yet.
    assert.deepEqual(roundsOf(dir), [], 'round 0 leaked before the author submitted')

    assert.equal(run(dir, ['submit', 'author-0.json']).code, 0)
    assert.ok(roundsOf(dir).includes('r0-critic.json'), 'submitting must unseal round 0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('produce: a full debate reaches agreement and exits 0', () => {
  const dir = project([CRITIC_BLIND, CRITIC_CRITIQUE, CRITIC_CLOSES])
  try {
    start(dir)
    run(dir, ['blind'])
    run(dir, ['submit', 'author-0.json'])

    const critique = run(dir, ['turn'])
    assert.match(critique.out, /\[blocker\] critic-r1-01/)
    assert.match(critique.out, /\[minor ⤓\] critic-r1-02/, 'the unevidenced blocker must be demoted')

    run(dir, ['submit', 'author-1.json'])
    run(dir, ['turn'])
    run(dir, ['submit', 'author-1.json'])

    const close = run(dir, ['close'])
    assert.equal(close.code, 0, close.out + close.err)
    assert.match(close.out, /DEBATE CLOSED — AGREED/)
    // The path is the point of the summary: the reader must be able to open the
    // document without working out where the debate ran.
    assert.match(close.out, /Read it: .+decision\.md/)

    const result = JSON.parse(readFileSync(join(dir, '.debate', SLUG, 'result.json'), 'utf8'))
    assert.equal(result.status, 'agreed')
    assert.equal(result.objections_demoted, 1)
    assert.equal(result.open_blockers.length, 0)

    const decision = readFileSync(join(dir, '.debate', SLUG, 'decision.md'), 'utf8')
    assert.match(decision, /critic-r1-01/)
    assert.match(decision, /critic-r1-02/, 'a demoted objection still appears in the record')
    assert.match(decision, /PCI-DSS SAQ-A/, 'the frozen criteria travel with the document')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('produce: an unresolved blocker escalates and exits 2, even when the author says agree', () => {
  const dir = project([CRITIC_BLIND, CRITIC_CRITIQUE])
  try {
    start(dir)
    run(dir, ['blind'])
    run(dir, ['submit', 'author-0.json'])
    run(dir, ['turn'])
    run(dir, ['submit', 'author-1.json']) // the author declares agreement

    const close = run(dir, ['close'])
    assert.equal(close.code, 2, 'the gate must fail loudly')
    assert.match(close.out, /DEBATE CLOSED — ESCALATED/)
    assert.match(close.out, /1 open blocker\(s\)/)
    assert.match(close.out, /BLOCKERS\s+critic-r1-01/, 'an open blocker must be named in the summary')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('editing the criteria after freezing halts the run', () => {
  const dir = project([CRITIC_BLIND])
  try {
    start(dir)
    writeFileSync(
      join(dir, '.debate', SLUG, 'context.md'),
      CONTEXT.replace('60', '80').replace('40', '20')
    )
    const blind = run(dir, ['blind'])
    assert.equal(blind.code, 1)
    assert.match(blind.err, /changed after it was frozen/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('commands out of turn fail without side effects', () => {
  const dir = project([CRITIC_BLIND])
  try {
    start(dir)
    const early = run(dir, ['turn'])
    assert.equal(early.code, 1)
    assert.match(early.err, /not available from phase 'criteria_frozen'/)
    assert.deepEqual(roundsOf(dir), [])

    run(dir, ['blind'])
    const twice = run(dir, ['blind'])
    assert.equal(twice.code, 1, 'the blind round must not be repeatable')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('criteria that do not sum to 100 are refused at freeze', () => {
  const dir = project([CRITIC_BLIND])
  try {
    const init = run(dir, ['init', '--slug', SLUG, '--shape', 'produce', '--source', 'text:payments'])
    assert.equal(init.code, 0)
    writeFileSync(join(dir, '.debate', SLUG, 'context.md'), CONTEXT.replace('60', '70'))
    const freeze = run(dir, ['freeze'])
    assert.equal(freeze.code, 1)
    assert.match(freeze.err, /sum to 110, not 100/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validate: the subject is snapshotted, so later edits cannot move the target', () => {
  const dir = project([CRITIC_CRITIQUE])
  try {
    mkdirSync(join(dir, 'docs'))
    const doc = join(dir, 'docs', 'process.md')
    writeFileSync(doc, '# Onboarding\n\nStep one. Step two.\n')

    const init = run(dir, ['init', '--slug', SLUG, '--shape', 'validate', '--source', 'file:docs/process.md'])
    assert.equal(init.code, 0, init.err)
    assert.match(init.out, /evidence policy: both/, 'a document is judged under `both`')

    writeFileSync(doc, '# Onboarding\n\nCompletely different content.\n')
    const snapshot = readFileSync(join(dir, '.debate', SLUG, 'subject', 'process.md'), 'utf8')
    assert.match(snapshot, /Step one/, 'the debate must keep arguing about what it snapshotted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Found by reading the exit codes rather than the output: `debate --help` printed
// the usage and exited 1, because the branch keyed off the positional command and
// `--help` never carries one. A human never notices; a `help:` target in a
// Makefile fails the build.
test('--help is a served request; only a bare invocation is a usage error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'debate-help-'))
  try {
    const help = run(dir, ['--help'])
    assert.equal(help.code, 0, `--help must exit 0\n${help.err}`)
    assert.match(help.out, /debate init --shape/)

    // Still true when a command is present -- asking for help is never a failure.
    assert.equal(run(dir, ['status', '--help']).code, 0)

    // And a bare invocation stays an error: there was no request to serve.
    const bare = run(dir, [])
    assert.equal(bare.code, 1, 'no command at all is still a usage error')
    assert.match(bare.out, /debate init --shape/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Found while documenting the flag: `--evidence externa` -- a typo for `external`
// -- was accepted by init, printed as "evidence policy: externa" as though it meant
// something, and then killed the run at the first submit with `unknown evidence
// policy`. That is after freeze, so the criteria written by hand were already lost
// to the re-init. The check belongs next to --shape's, before anything is written.
test('init rejects an unknown evidence policy instead of dying after the criteria are frozen', () => {
  const dir = project([CRITIC_CRITIQUE])
  try {
    writeFileSync(join(dir, 'plan.md'), '# Plan\n\nSomething.\n')
    const init = run(dir, [
      'init', '--slug', SLUG, '--shape', 'validate', '--source', 'file:plan.md',
      '--evidence', 'externa',
    ])
    assert.equal(init.code, 1, 'a misspelled policy must not start a run')
    assert.match(init.err, /--evidence must be one of/)
    assert.match(init.err, /external/, 'the error has to name the accepted values')

    // A refused init leaves nothing behind at all -- not even the home directory.
    assert.equal(existsSync(join(dir, '.debate')), false, 'a refused init must not write')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
