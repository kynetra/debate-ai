#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../src/config.mjs'
import { parseContext } from '../src/criteria.mjs'
import { assertTransition, exhausted, nextStep } from '../src/machine.mjs'
import { blindPrompt, critiquePrompt } from '../src/prompts.mjs'
import { buildTimeline } from '../src/timeline.mjs'
import { buildResult, describeNotes, LABELS_FOR, renderDecision } from '../src/render.mjs'
import { AUTHOR, CRITIC, converge, fold } from '../src/ledger.mjs'
import {
  assertFrozen, busAppend, busRead, debateDir, layout, prepareDir, readJson, readSubject,
  readTurns, sha256, turnPath, writeJsonAtomic, STATE_VERSION,
} from '../src/store.mjs'
import { acceptTurn, EVIDENCE_POLICIES, TurnRejected } from '../src/validate.mjs'
import {
  candidatesFor, defaultEvidencePolicy, deriveSlug, materialize, parseSource, writeSubject,
} from '../src/subject.mjs'

const SCHEMA_PATH = fileURLToPath(new URL('../schema/turn.model.json', import.meta.url))
const CWD = process.cwd()

// ── argv ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=')
      const next = argv[i + 1]
      if (inline !== undefined) flags[key] = inline
      else if (next && !next.startsWith('--')) flags[key] = argv[++i]
      else flags[key] = true
    } else positional.push(arg)
  }
  return { flags, positional }
}

function die(message, code = 1) {
  console.error(`error: ${message}`)
  process.exit(code)
}

// ── provider ────────────────────────────────────────────────────────────────

async function getProvider(name) {
  if (name === 'mock') return import('../src/providers/mock.mjs')
  if (name === 'agy') return import('../src/providers/agy.mjs')
  throw new Error(`unknown provider '${name}'`)
}

/**
 * One repair attempt, and it costs budget like any other call.
 *
 * The provider's own schema enforcement is best-effort — it can and does emit
 * payloads that fail validation. Hiding the retry from the budget would
 * understate what the debate actually cost, so it is counted.
 */
async function askCritic({ provider, prompt, state, paths, config, meta, rawPath }) {
  let attempt = 0
  let lastError = null
  let currentPrompt = prompt

  while (attempt <= config.max_repairs) {
    if (state.calls_used >= state.budget)
      throw new Error(
        `call budget spent (${state.budget}). Close with 'debate close', or raise DEBATE_BUDGET.`
      )

    let response
    try {
      response = provider.call({
        prompt: currentPrompt,
        schemaPath: SCHEMA_PATH,
        config,
        repoDir: CWD,
      })
    } catch (err) {
      // Only charge budget for calls that actually reached the provider. A
      // spawn failure consumed no quota, and pretending otherwise overstates
      // what the debate cost.
      if (err.reachedProvider !== false) state.calls_used += 1
      lastError = err
      if (err.raw) writeFileSync(`${rawPath}.${attempt}.raw`, err.raw, 'utf8')
      busAppend(paths, { event: 'provider_error', attempt, detail: err.message })
      attempt += 1
      currentPrompt = repairPrompt(prompt, [err.message])
      continue
    }

    state.calls_used += 1
    state.usage = addUsage(state.usage, response.usage)
    writeFileSync(`${rawPath}.${attempt}.raw`, response.raw, 'utf8')

    try {
      return acceptTurn(response.payload, meta)
    } catch (err) {
      if (!(err instanceof TurnRejected)) throw err
      lastError = err
      busAppend(paths, { event: 'turn_rejected', attempt, detail: err.errors })
      attempt += 1
      currentPrompt = repairPrompt(prompt, err.errors)
    }
  }
  throw new Error(`the critic could not produce a valid turn after ${attempt} attempt(s).\n${lastError?.message ?? ''}`)
}

/**
 * A repair prompt must not be materially larger than the prompt it repairs.
 * The first version appended the raw rejection list, which on a verbose failure
 * added kilobytes and pushed the retry past the command-line limit -- the retry
 * then failed for a completely different reason than the original.
 */
const REPAIR_BUDGET = 1_200

function repairPrompt(prompt, messages) {
  const unique = [...new Set(messages)]
  let block = unique.map((m) => `- ${m}`).join('\n')
  if (block.length > REPAIR_BUDGET) {
    block = `${block.slice(0, REPAIR_BUDGET)}\n- (…${unique.length} problem(s) in total)`
  }
  return `${prompt}\n\n## Your previous attempt was rejected\n\n${block}\n\nFix exactly these and return only the JSON object.`
}

function addUsage(a = {}, b = {}) {
  const keys = ['input_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens']
  return Object.fromEntries(keys.map((k) => [k, (a[k] ?? 0) + (b[k] ?? 0)]))
}

// ── loading ─────────────────────────────────────────────────────────────────

function load(flags) {
  const config = loadConfig(CWD, cliOverrides(flags))
  const slug = flags.slug ?? currentSlug(config)
  if (!slug) die(`no active debate. Start one with 'debate init --source …'`)
  const paths = layout(debateDir(CWD, config.home, slug))
  if (!existsSync(paths.state)) die(`debate '${slug}' is not initialized`)
  const state = readJson(paths.state)
  assertFrozen(paths, state)
  return { config, paths, state, slug }
}

function cliOverrides(flags) {
  return {
    home: flags.home,
    provider: flags.provider,
    model: flags.model,
    output_language: flags.lang,
    max_rounds: flags.rounds ? Number(flags.rounds) : undefined,
    budget: flags.budget ? Number(flags.budget) : undefined,
  }
}

function currentSlug(config) {
  const pointer = resolve(CWD, config.home, '.current')
  return existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : null
}

function save(paths, state) {
  writeJsonAtomic(paths.state, state)
}

function contextOf(paths) {
  const raw = readFileSync(paths.context, 'utf8')
  return { raw, ...parseContext(raw) }
}

// ── commands ────────────────────────────────────────────────────────────────

const CONTEXT_SCAFFOLD = `# Context

<!-- What is being decided, and the real constraints it lives under. Derived from
     the repository, not invented. This file must NOT contain a solution: naming
     one here anchors the whole debate and makes round 0 theatre. -->

## Out of scope

## Constraints (pass/fail)

<!-- Hard requirements. Not scored — violating one is an automatic blocker. -->

## Criteria (sum to 100)

<!-- Four to six. Each names a consequence, not a technique, and discriminates
     between candidates. They freeze on 'debate freeze' and cannot change after. -->
`

async function cmdInit(flags) {
  const config = loadConfig(CWD, cliOverrides(flags))
  const shape = flags.shape ?? 'produce'
  if (!['produce', 'validate'].includes(shape)) die(`--shape must be produce or validate`)
  if (!flags.source) die(`--source is required (text: file: diff: glob:)`)

  const source = parseSource(flags.source)
  // Checked here, next to --shape, because the alternative is where it used to
  // fail: init accepted the typo, printed it as the policy, froze the criteria,
  // and only then died at the first turn -- by which point the hand-written
  // criteria were gone with the re-init.
  const evidence = flags.evidence ?? defaultEvidencePolicy(source.kind)
  if (!EVIDENCE_POLICIES[evidence])
    die(`--evidence must be one of ${Object.keys(EVIDENCE_POLICIES).join(', ')} — got '${evidence}'`)

  const slug = flags.slug ?? deriveSlug(source, CWD)
  const dir = debateDir(CWD, config.home, slug)
  const paths = layout(dir)

  const report = prepareDir(dir, { force: Boolean(flags.force) })
  const { files, meta } = materialize(source, { cwd: CWD, limits: config })
  writeSubject(files, paths.subject)
  writeFileSync(paths.context, CONTEXT_SCAFFOLD, 'utf8')
  writeFileSync(resolve(CWD, config.home, '.current'), slug, 'utf8')

  const state = {
    version: STATE_VERSION,
    slug,
    shape,
    phase: 'init',
    status: 'open',
    subject: meta,
    subject_sha256: meta.sha256,
    criteria_sha256: null,
    evidence_policy: evidence,
    language: config.output_language,
    provider: config.provider,
    model: config.model,
    round: 0,
    seq: 0,
    calls_used: 0,
    max_rounds: config.max_rounds,
    budget: config.budget,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 },
    out: flags.out ?? null,
    created_at: new Date().toISOString(),
  }
  save(paths, state)
  busAppend(paths, { event: 'init', slug, shape, source: meta.source })

  if (report.wiped)
    console.log(`(wiped a previous run${report.hadDecision ? ', including its decision.md' : ''})`)
  console.log(`debate '${slug}' initialized — ${shape}, ${meta.source}`)
  console.log(`subject: ${meta.file_count} file(s), ${meta.lines} lines`)
  console.log(`evidence policy: ${state.evidence_policy}`)
  console.log(`\nNEXT: ${nextStep(state).command}\n  ${nextStep(state).detail}`)
}

function cmdFreeze(flags) {
  const { paths, state } = load(flags)
  const to = assertTransition('freeze', state)

  const raw = readFileSync(paths.context, 'utf8')
  const { criteria, constraints, language } = parseContext(raw)

  state.criteria_sha256 = sha256(raw)
  state.language = state.language === 'auto' ? language : state.language
  state.phase = to
  save(paths, state)
  busAppend(paths, { event: 'freeze', criteria_sha256: state.criteria_sha256 })

  console.log(`criteria frozen (${criteria.length} criteria, ${constraints.length} constraint(s))`)
  for (const c of criteria) console.log(`  ${String(c.weight).padStart(3)}  ${c.label}  [${c.key}]`)
  console.log(`output language: ${state.language}`)
  console.log(`\nNEXT: ${nextStep(state).command}\n  ${nextStep(state).detail}`)
}

async function cmdBlind(flags) {
  const { config, paths, state } = load(flags)
  const to = assertTransition('blind', state)
  if (existsSync(turnPath(paths, 0, AUTHOR)))
    die(`your proposal already exists — round 0 stopped being blind. Aborted.`)

  const provider = await getProvider(state.provider)
  const context = contextOf(paths)
  const prompt = blindPrompt({
    context: context.raw,
    subject: readSubject(paths),
    criteria: context.criteria,
    constraints: context.constraints,
    candidates: candidatesFor(state.shape),
    evidence_policy: state.evidence_policy,
    language: state.language,
    sourceKind: parseSource(state.subject?.source ?? 'text:').kind,
  })

  state.seq += 1
  const turn = await askCritic({
    provider, prompt, state, paths, config,
    // The raw provider output carries the proposal verbatim, so it is sealed
    // alongside it. Leaving it in rounds/ would make the blind round blind in
    // name only -- the author could just read the debug file.
    rawPath: join(paths.dir, '.held-r0-critic'),
    meta: {
      author: CRITIC, round: 0, seq: state.seq,
      evidence_policy: state.evidence_policy,
      criteria: context.criteria,
      candidates: candidatesFor(state.shape),
    },
  })

  // Sealed, not shown. Blindness comes from ordering -- the author writes
  // before this file is ever moved into rounds/ -- so neither side anchors on
  // the other.
  writeJsonAtomic(paths.held, turn)

  state.phase = to
  save(paths, state)
  busAppend(paths, { event: 'blind', author: CRITIC, sealed: true })

  console.log(`the critic has proposed. Its proposal is SEALED and will stay unreadable`)
  console.log(`until you submit yours.\n`)
  console.log(`NEXT: ${nextStep(state).command}\n  ${nextStep(state).detail}`)
}

function cmdSubmit(flags, positional) {
  const { paths, state } = load(flags)
  const to = assertTransition('submit', state)
  const file = positional[0]
  if (!file) die(`usage: debate submit <turn.json>`)
  if (!existsSync(file)) die(`no such file: ${file}`)

  const context = contextOf(paths)
  state.seq += 1
  let turn
  try {
    turn = acceptTurn(JSON.parse(readFileSync(file, 'utf8')), {
      author: AUTHOR, round: state.round, seq: state.seq,
      evidence_policy: state.evidence_policy,
      criteria: context.criteria,
      candidates: candidatesFor(state.shape),
    })
  } catch (err) {
    die(err.message)
  }

  writeJsonAtomic(turnPath(paths, state.round, AUTHOR), turn)

  // Submitting is what unseals round 0. Only now can the author see the critic
  // -- the turn and every raw artifact that would have given it away.
  let unsealed = false
  if (state.phase === 'sealed' && existsSync(paths.held)) {
    renameSync(paths.held, turnPath(paths, 0, CRITIC))
    for (const name of readdirSync(paths.dir).filter((n) => n.startsWith('.held-'))) {
      renameSync(join(paths.dir, name), join(paths.rounds, name.slice('.held-'.length)))
    }
    unsealed = true
  }

  state.phase = to
  save(paths, state)
  busAppend(paths, { event: 'submit', author: AUTHOR, round: state.round, verdict: turn.verdict })

  console.log(`turn recorded — round ${state.round}, verdict ${turn.verdict}`)
  if (turn.objections.length > 0) {
    const demoted = turn.objections.filter((o) => o.demoted_by_validator)
    console.log(`  ${turn.objections.length} objection(s)${demoted.length ? `, ${demoted.length} demoted by the validator` : ''}`)
    for (const o of demoted) console.log(`  ⤓ ${o.id}: ${o.demotion_reason}`)
  }
  if (unsealed) console.log(`\nUNSEALED: ${turnPath(paths, 0, CRITIC)}`)
  console.log(`\nNEXT: ${nextStep(state).command}\n  ${nextStep(state).detail}`)
}

async function cmdTurn(flags) {
  const { config, paths, state } = load(flags)
  const to = assertTransition('turn', state)

  const stop = exhausted(state)
  if (stop) {
    console.log(`${stop}. Nothing more to run — close it.`)
    console.log(`\nNEXT: debate close`)
    return
  }

  const provider = await getProvider(state.provider)
  const context = contextOf(paths)
  const turns = readTurns(paths)
  const ledger = fold(turns, context)
  const round = state.round + 1

  const prompt = critiquePrompt({
    context: context.raw,
    subject: readSubject(paths),
    criteria: context.criteria,
    constraints: context.constraints,
    candidates: candidatesFor(state.shape),
    evidence_policy: state.evidence_policy,
    language: state.language,
    sourceKind: parseSource(state.subject?.source ?? 'text:').kind,
    round,
    maxRounds: state.max_rounds,
    turns,
    openObjections: ledger.objections.filter((o) => !o.resolved),
    shape: state.shape,
  })
  writeFileSync(join(paths.rounds, `r${round}-critic.prompt.md`), prompt, 'utf8')

  state.round = round
  state.seq += 1
  const turn = await askCritic({
    provider, prompt, state, paths, config,
    rawPath: join(paths.rounds, `r${round}-critic`),
    meta: {
      author: CRITIC, round, seq: state.seq,
      evidence_policy: state.evidence_policy,
      criteria: context.criteria,
      candidates: candidatesFor(state.shape),
    },
  })

  writeJsonAtomic(turnPath(paths, round, CRITIC), turn)
  state.phase = to
  save(paths, state)
  busAppend(paths, { event: 'turn', author: CRITIC, round, verdict: turn.verdict })

  console.log(`round ${round} — critic: ${turn.verdict}`)
  console.log(`  ${turn.summary}`)
  for (const o of turn.objections) {
    console.log(`  [${o.severity}${o.demoted_by_validator ? ' ⤓' : ''}] ${o.id}: ${o.claim}`)
  }
  for (const u of turn.objection_updates ?? []) {
    console.log(`  ${u.resolved ? '✓' : '✗'} ${u.id}: ${u.note}`)
  }
  if (turn.criteria_challenge)
    console.log(`\n⚠ CRITERIA CHALLENGED — this aborts the run. Close it and start over.`)
  console.log(`\nNEXT: ${nextStep(state).command}\n  ${nextStep(state).detail}`)
}

function cmdStatus(flags) {
  const { paths, state } = load(flags)
  const context = existsSync(paths.context) ? contextOf(paths) : { criteria: [] }
  const ledger = fold(readTurns(paths), context)
  const step = nextStep(state)

  console.log(`debate:    ${state.slug}`)
  console.log(`shape:     ${state.shape}`)
  console.log(`subject:   ${state.subject?.source}`)
  console.log(`phase:     ${state.phase}`)
  console.log(`round:     ${state.round}/${state.max_rounds}`)
  console.log(`calls:     ${state.calls_used}/${state.budget}   (${state.usage?.total_tokens ?? 0} tokens)`)
  console.log(`policy:    ${state.evidence_policy}`)
  console.log(`verdicts:  author=${ledger.lastVerdicts.author ?? '—'}  critic=${ledger.lastVerdicts.critic ?? '—'}`)
  console.log(`objections: ${ledger.counts.total} (${ledger.counts.open_blockers} open blocker(s), ${ledger.counts.demoted} demoted)`)
  for (const o of ledger.openBlockers) console.log(`  ! ${o.id} [${o.author}] ${o.claim}`)
  console.log(`\nNEXT: ${step.command}\n  ${step.detail}`)
}

function cmdClose(flags) {
  const { paths, state } = load(flags)
  const to = assertTransition('close', state)

  const context = contextOf(paths)
  const turns = readTurns(paths)
  const ledger = fold(turns, context)
  const convergence = converge(ledger)
  const timeline = buildTimeline(busRead(paths), turns)

  const lang = state.language === 'auto' ? context.language : state.language
  const decisionPath = state.out ? resolve(CWD, state.out) : paths.decision

  writeFileSync(
    decisionPath,
    renderDecision({ state, context: context.raw, ledger, convergence, turns, timeline, lang }),
    'utf8'
  )
  state.phase = to
  state.status = convergence.status
  save(paths, state)
  writeJsonAtomic(paths.result, buildResult({ state, ledger, convergence, decisionPath, turns }))
  busAppend(paths, { event: 'close', status: convergence.status })

  printSummary({ state, paths, ledger, convergence, decisionPath, timeline })

  // Loud failure on purpose: this is what lets the debate gate something.
  process.exit(convergence.status === 'agreed' ? 0 : 2)
}

/**
 * The closing summary.
 *
 * Every path is absolute so it can be opened straight from the terminal without
 * working out where the debate ran -- the working directory is not necessarily
 * where the reader is, and `decision.md` is the whole point of the run. The
 * counts are here too so the document does not have to be opened just to learn
 * whether anything is still unresolved.
 */
const clamp = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

function printSummary({ state, paths, ledger, convergence, decisionPath, timeline = [] }) {
  const rule = '─'.repeat(74)
  const row = (label, value) => console.log(`  ${label.padEnd(13)}${value}`)

  // Roles, never model names. Swapping the counterpart adapter must not make the
  // chronology wrong.
  const ACTOR = { author: 'author ', critic: 'critic ' }

  console.log(`\n${rule}`)
  console.log(`  DEBATE CLOSED — ${convergence.status.toUpperCase()}`)
  console.log(`${rule}\n`)

  row('decision', decisionPath)
  row('result', paths.result)
  row('trace', paths.bus)
  row('turns', paths.rounds)
  console.log()

  row('subject', clamp(state.subject?.source ?? '—', 88))
  row('shape', `${state.shape}${' '.repeat(Math.max(1, 15 - state.shape.length))}rounds     ${state.round}/${state.max_rounds}`)
  row(
    'evidence',
    `${state.evidence_policy}${' '.repeat(Math.max(1, 15 - state.evidence_policy.length))}calls      ` +
      `${state.calls_used}/${state.budget}  (${state.usage?.total_tokens ?? 0} tokens)`
  )
  console.log()

  if (timeline.length > 0) {
    timeline.forEach((entry, i) => {
      const step = entry.round != null && entry.role ? `r${entry.round} ${entry.role}` : entry.event
      row(
        i === 0 ? 'timeline' : '',
        `${entry.elapsed.padStart(5)}  ${(ACTOR[entry.actor] ?? 'engine ').padEnd(8)}` +
          `${step.padEnd(14)}${(entry.verdict ?? '').padEnd(9)}${clamp(describeNotes(entry.notes, LABELS_FOR('en')), 72)}`
      )
    })
    console.log()
  }

  const c = ledger.counts
  row(
    'objections',
    `${c.total} raised · ${c.resolved} resolved · ${c.demoted} demoted · ${c.open_blockers} open blocker(s)`
  )

  const board = Object.entries(ledger.scores ?? {}).filter(
    ([, s]) => s.author_total != null || s.critic_total != null
  )
  if (board.length > 0) {
    console.log()
    board.forEach(([candidate, s], i) => {
      row(
        i === 0 ? 'scores' : '',
        `${candidate.padEnd(20)}author ${String(s.author_total ?? '—').padStart(3)}   critic ${String(s.critic_total ?? '—').padStart(3)}`
      )
    })
  }

  if (convergence.reasons?.length > 0) {
    console.log()
    convergence.reasons.forEach((reason, i) => row(i === 0 ? 'why not' : '', reason))
  }

  // Anything left open is what the reader has to act on, so it is named here
  // rather than left for them to find in the table.
  if (ledger.openBlockers.length > 0) {
    console.log()
    ledger.openBlockers.forEach((o, i) =>
      row(i === 0 ? 'BLOCKERS' : '', `${o.id} [${o.author}] ${clamp(o.claim, 88)}`)
    )
  }

  // Non-blocking but still open: they did not stop the decision, and they are
  // exactly the kind of thing that gets lost if nobody names it.
  const lingering = ledger.objections.filter((o) => !o.resolved && o.severity !== 'blocker')
  if (lingering.length > 0) {
    console.log()
    lingering.forEach((o, i) =>
      row(i === 0 ? 'still open' : '', `${o.id} [${o.severity}] ${clamp(o.claim, 88)}`)
    )
  }

  console.log(`\n${rule}`)
  console.log(`  Read it: ${decisionPath}`)
  console.log(`${rule}\n`)
}

async function cmdDoctor(flags) {
  const config = loadConfig(CWD, cliOverrides(flags))
  const provider = await getProvider(config.provider)
  const result = provider.check()

  console.log(`node:      ${process.version}`)
  console.log(`cwd:       ${CWD}`)
  console.log(`home:      ${config.home}`)
  console.log(`provider:  ${config.provider} — ${result.ok ? 'ok' : `FAIL: ${result.detail}`}`)
  if (result.models) {
    const known = result.models.includes(config.model)
    console.log(`model:     ${config.model} — ${known ? 'available' : 'NOT in the provider list'}`)
    if (!known) console.log(`           available: ${result.models.join(', ')}`)
  }
  process.exit(result.ok ? 0 : 1)
}

function cmdClean(flags) {
  const config = loadConfig(CWD, cliOverrides(flags))
  const target = flags.slug
    ? debateDir(CWD, config.home, flags.slug)
    : resolve(CWD, config.home)
  rmSync(target, { recursive: true, force: true })
  console.log(`removed ${target}`)
}

// ── entry ───────────────────────────────────────────────────────────────────

const USAGE = `debate — adversarial debate between two models, under a deterministic protocol

  debate init --shape produce|validate --source text:|file:|diff:|glob: [--evidence …]
  debate freeze                 freeze the criteria in context.md
  debate blind                  the critic proposes first, sealed (produce only)
  debate submit <turn.json>     record the author's turn
  debate turn                   the critic's turn
  debate status                 where the run is, and the exact next command
  debate close                  write decision.md and result.json; exit 0 agreed / 2 escalated
  debate doctor                 check the provider and the model
  debate clean [--slug s]       delete working state
`

const COMMANDS = {
  init: cmdInit, freeze: cmdFreeze, blind: cmdBlind, submit: cmdSubmit,
  turn: cmdTurn, status: cmdStatus, close: cmdClose, doctor: cmdDoctor, clean: cmdClean,
}

const { flags, positional } = parseArgs(process.argv.slice(2))
const command = positional.shift()

if (!command || flags.help) {
  console.log(USAGE)
  // `--help` is a request, and a served request exits 0. Only a bare invocation
  // with nothing to serve is a usage error. This used to be `command ? 0 : 1`,
  // which keyed off the wrong thing: `--help` carries no positional command, so
  // asking for help exited 1. Invisible to a human reading the terminal, fatal
  // for a `help:` target in a Makefile or a CI smoke check.
  process.exit(flags.help ? 0 : 1)
}
if (!COMMANDS[command]) die(`unknown command '${command}'\n\n${USAGE}`)

try {
  await COMMANDS[command](flags, positional)
} catch (err) {
  die(err.message)
}
