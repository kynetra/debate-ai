import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

export const STATE_VERSION = 1

export function debateDir(cwd, home, slug) {
  return resolve(cwd, home, slug)
}

export function layout(dir) {
  return {
    dir,
    state: join(dir, 'state.json'),
    context: join(dir, 'context.md'),
    subject: join(dir, 'subject'),
    // Round 0 of `produce` lands here and stays unreachable until the author
    // submits. Blindness is enforced by ordering, but there is no reason to
    // leave the file sitting in rounds/ tempting anyone.
    held: join(dir, '.held.json'),
    rounds: join(dir, 'rounds'),
    bus: join(dir, 'bus.jsonl'),
    decision: join(dir, 'decision.md'),
    result: join(dir, 'result.json'),
  }
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Write to a sibling temp file and rename over the target. A half-written
 * state.json after a kill would be worse than none: the run would look
 * resumable and would not be.
 */
export function writeAtomic(path, contents) {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, contents, 'utf8')
  renameSync(temp, path)
}

export function writeJsonAtomic(path, value) {
  writeAtomic(path, JSON.stringify(value, null, 2) + '\n')
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Creates the debate directory, wiping any previous run.
 *
 * Nothing is archived and nothing is retained: a new debate must not inherit a
 * single byte from the last one. The one case worth stopping for is a run left
 * mid-flight, where discarding really does lose work.
 *
 * @returns {{wiped: boolean, hadDecision: boolean, unfinished: boolean}}
 */
export function prepareDir(dir, { force = false } = {}) {
  const paths = layout(dir)
  const report = { wiped: false, hadDecision: false, unfinished: false }

  if (existsSync(dir)) {
    report.wiped = true
    report.hadDecision = existsSync(paths.decision)
    if (existsSync(paths.state)) {
      try {
        report.unfinished = readJson(paths.state).phase !== 'closed'
      } catch {
        report.unfinished = false // unreadable state is not work worth saving
      }
    }
    if (report.unfinished && !force) {
      throw new UnfinishedDebate(dir)
    }
    rmSync(dir, { recursive: true, force: true })
  }

  mkdirSync(paths.rounds, { recursive: true })
  mkdirSync(paths.subject, { recursive: true })
  // Self-ignoring, so nothing has to touch the project's own .gitignore.
  writeFileSync(join(dir, '..', '.gitignore'), '*\n', 'utf8')
  return report
}

export class UnfinishedDebate extends Error {
  constructor(dir) {
    super(
      `there is an unfinished debate in ${dir}.\n` +
        `Resume it with 'debate status', or start over with 'debate init --force'.`
    )
    this.name = 'UnfinishedDebate'
  }
}

export class HashMismatch extends Error {
  constructor(what, path) {
    super(
      `${what} changed after it was frozen (${path}).\n` +
        `The run cannot continue: every turn so far was argued against the old text.\n` +
        `Revert the file, or start a new debate with the criteria you actually want.`
    )
    this.name = 'HashMismatch'
  }
}

/**
 * The frozen yardstick is verified on every transition, not just on the turn
 * that reads it. Freezing is a mechanism, not a promise -- if context.md can be
 * edited mid-run, the criteria are written after the proposals are on the
 * table, which is the exact failure the whole protocol exists to prevent.
 */
export function assertFrozen(paths, state) {
  if (state.criteria_sha256) {
    const actual = sha256(readFileSync(paths.context, 'utf8'))
    if (actual !== state.criteria_sha256) throw new HashMismatch('context.md', paths.context)
  }
  if (state.subject_sha256) {
    const actual = sha256(readSubject(paths))
    if (actual !== state.subject_sha256) throw new HashMismatch('the subject snapshot', paths.subject)
  }
}

export function readSubject(paths) {
  if (!existsSync(paths.subject)) return ''
  return readdirSync(paths.subject)
    .sort()
    .map((name) => `--- ${name} ---\n${readFileSync(join(paths.subject, name), 'utf8')}`)
    .join('\n')
}

/** Append-only. The turns and this log are the truth; state.json is a cache. */
export function busAppend(paths, entry) {
  appendFileSync(paths.bus, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
}

export function busRead(paths) {
  if (!existsSync(paths.bus)) return []
  return readFileSync(paths.bus, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

export function readTurns(paths) {
  if (!existsSync(paths.rounds)) return []
  return readdirSync(paths.rounds)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(join(paths.rounds, name)))
    .sort((a, b) => a.seq - b.seq)
}

export function turnPath(paths, round, author) {
  return join(paths.rounds, `r${round}-${author}.json`)
}
