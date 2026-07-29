import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DEFAULTS } from '../src/config.mjs'
import { defaultEvidencePolicy, deriveSlug, materialize, parseSource } from '../src/subject.mjs'

const git = (dir, ...args) =>
  spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'debate-subject-'))
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'test')
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'src', 'a.js'), 'const a = 1\n')
  writeFileSync(join(dir, 'docs', 'b.md'), '# doc\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'src', 'a.js'), 'const a = 2\nconst c = 3\n')
  writeFileSync(join(dir, 'docs', 'b.md'), '# doc\n\nchanged\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'second')
  return dir
}

test('a diff subject accepts a pathspec, so a branch can be narrowed', () => {
  // Without this, the only lever on an oversized diff was choosing a different
  // commit range -- and the subject has to fit inside every prompt.
  const dir = repo()
  try {
    const whole = materialize(parseSource('diff:HEAD~1..HEAD'), { cwd: dir, limits: DEFAULTS })
    assert.match(whole.files[0].contents, /a\.js/)
    assert.match(whole.files[0].contents, /b\.md/)

    const narrowed = materialize(parseSource('diff:HEAD~1..HEAD -- src'), { cwd: dir, limits: DEFAULTS })
    assert.match(narrowed.files[0].contents, /a\.js/)
    assert.doesNotMatch(narrowed.files[0].contents, /b\.md/, 'the pathspec must exclude docs')
    assert.ok(narrowed.meta.bytes < whole.meta.bytes)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an empty diff is refused rather than debated', () => {
  const dir = repo()
  try {
    assert.throws(
      () => materialize(parseSource('diff:HEAD..HEAD'), { cwd: dir, limits: DEFAULTS }),
      (err) => /nothing to review/.test(err.message)
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an oversized subject is refused at init, and the message offers a pathspec', () => {
  // The limits used to contradict each other: init allowed 80KB while a prompt
  // caps at 26KB, so a large diff passed init and then no round could be built.
  const dir = repo()
  try {
    writeFileSync(join(dir, 'src', 'big.js'), 'x'.repeat(40_000))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'big')

    assert.throws(
      () => materialize(parseSource('diff:HEAD~1..HEAD'), { cwd: dir, limits: DEFAULTS }),
      (err) => /too large/.test(err.message) && /pathspec/.test(err.message)
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the subject limits leave room for the prompt scaffolding', () => {
  // The prompt cap is 26000 characters and carries the criteria, the debate so
  // far and the instructions besides the subject.
  assert.ok(DEFAULTS.subject_max_bytes <= 20_000, `subject cap is ${DEFAULTS.subject_max_bytes}`)
})

test('the evidence policy follows the kind of subject', () => {
  assert.equal(defaultEvidencePolicy('diff'), 'local')
  assert.equal(defaultEvidencePolicy('glob'), 'local')
  assert.equal(defaultEvidencePolicy('file'), 'both')
  assert.equal(defaultEvidencePolicy('text'), 'both')
})

test('a diff slug survives a pathspec', () => {
  const slug = deriveSlug(parseSource('diff:main..HEAD -- src/payments'), process.cwd())
  assert.match(slug, /^review-/)
  assert.doesNotMatch(slug, /[^a-z0-9-]/, 'a slug becomes a directory name')
})
