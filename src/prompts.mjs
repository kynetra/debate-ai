import { EVIDENCE_POLICIES } from './validate.mjs'

/**
 * Prompt assembly.
 *
 * Prompts are always English -- models follow instructions better in it and it
 * keeps the templates contributable. The debate's prose comes back in the
 * configured language; only structure stays canonical.
 *
 * Everything the other side needs is injected here, from disk. The critic is
 * never asked to go and read the debate for itself: an instruction to open
 * files is a suggestion, and a prompt is a fact. (The original design left this
 * implicit and the critic simply never saw the prior rounds.)
 */

const LANGUAGE_NAMES = { es: 'Spanish', en: 'English' }

function preamble({ language }) {
  return `You are the CRITIC in a structured, adversarial debate. Another model is
the AUTHOR. A deterministic engine — not you, and not the author — decides how many
rounds there are, which objections count, and whether the debate has converged.

Write every free-text field in ${LANGUAGE_NAMES[language] ?? 'English'}.
Do NOT translate property names or enum values: "verdict", "severity", "agree",
"partial", "disagree", "blocker", "major", "minor" are machine values and must appear
exactly as written. A translated enum makes the turn unparseable and wastes the call.

Do not restate these instructions. Return only the JSON object.`
}

function yardstick({ constraints, criteria, candidates, evidence_policy }) {
  const policy = EVIDENCE_POLICIES[evidence_policy]
  return `
## Frozen criteria

These were fixed before any proposal existed and cannot change. Argue within them.

${criteria.map((c) => `- \`${c.key}\` — ${c.label} (weight ${c.weight})`).join('\n')}

Score every candidate on every criterion, 0–10, using those exact keys.
Candidates you must score: ${candidates.map((c) => `\`${c}\``).join(', ')}.
Do not compute totals; the engine applies the weights.

${
  constraints.length > 0
    ? `## Constraints (pass/fail, not tradeoffs)

${constraints.map((c) => `- ${c}`).join('\n')}

These are not scored. If a candidate violates one, report it in
\`constraint_violations\` — it becomes a blocker automatically and cannot be demoted.`
    : '## Constraints\n\nNone were declared.'
}

## What makes an objection admissible

The engine applies the \`${evidence_policy}\` policy: a \`blocker\` must carry
${policy.describe}, plus a concrete \`alternative\`.

A blocker that does not is **automatically demoted to \`minor\`** and marked as demoted in
the final document. The claim survives; its power to stop the decision does not. Generic
best practice, stated confidently, is worth nothing here — name who runs the alternative
in production, or point at the exact line that fails and how.

Raise \`criteria_challenge\` ONLY if the frozen criteria genuinely cannot measure this
decision — a missing criterion that changes the answer, not one you would have weighted
differently. It aborts the entire run. It is not a way to win an argument.`
}

export function blindPrompt({ context, subject, criteria, constraints, candidates, evidence_policy, language }) {
  return `${preamble({ language })}

This is round 0, and it is blind: the author's proposal does not exist yet and you will
not see it. Propose independently. Anchoring on someone else's answer is exactly what
this round exists to prevent.

# Context

${context}

# Subject

${subject}
${yardstick({ constraints, criteria, candidates, evidence_policy })}

## Your turn

Set \`role\` to "proposal" and put your full design in \`proposal\` (markdown).
Set \`verdict\` to "disagree" — nothing has been agreed yet.
Score only \`critic_proposal\`; the author's does not exist.
Leave \`objections\` empty: there is nothing to object to yet.`
}

export function critiquePrompt({
  context,
  subject,
  criteria,
  constraints,
  candidates,
  evidence_policy,
  language,
  round,
  maxRounds,
  turns,
  openObjections,
  shape,
}) {
  return `${preamble({ language })}

This is round ${round} of at most ${maxRounds}.

# Context

${context}

# Subject

${subject}
${yardstick({ constraints, criteria, candidates, evidence_policy })}

# The debate so far

${renderTurns(turns)}

${renderLedger(openObjections)}

## Your turn

${
  shape === 'produce'
    ? `Both proposals are now on the table. Attack the author's on the merits, and say
plainly where theirs is better than yours — conceding is not losing, and the engine
records concessions.`
    : `Attack the subject on the merits, using the author's stated intent above as what it
was trying to do.`
}

- Set \`role\` to "critique".
- For every objection of YOURS still open above, emit an \`objection_updates\` entry using
  its exact id: \`resolved: true\` if the author's rebuttal actually answered it,
  \`resolved: false\` with a note if it still stands. **Only your own objections respond to
  your updates** — an update to one of the author's is discarded by the engine.
- An unresolved blocker of yours keeps the debate from converging. Do not leave one open
  out of inertia, and do not close one to be agreeable.
- Set \`verdict\` honestly. A recorded disagreement is worth more than a manufactured
  consensus; "agree" is not how you end the conversation politely.`
}

function renderTurns(turns) {
  if (turns.length === 0) return '_(nothing yet)_'
  return turns
    .map((turn) => {
      const parts = [`### Round ${turn.round} — ${turn.author} (${turn.role}, verdict: ${turn.verdict})`]
      parts.push(turn.summary)
      if (turn.proposal) parts.push(`\n**Proposal:**\n\n${turn.proposal}`)
      if (turn.concessions?.length)
        parts.push(`\n**Conceded:** ${turn.concessions.map((c) => `\n- ${c}`).join('')}`)
      if (turn.objections?.length)
        parts.push(
          `\n**Objections raised:**${turn.objections
            .map(
              (o) =>
                `\n- \`${o.id}\` [${o.severity}${o.demoted_by_validator ? ', DEMOTED by the engine' : ''}] ${o.claim}` +
                (o.alternative ? `\n  alternative: ${o.alternative}` : '')
            )
            .join('')}`
        )
      if (turn.open_questions?.length)
        parts.push(`\n**Open questions:** ${turn.open_questions.join('; ')}`)
      return parts.join('\n')
    })
    .join('\n\n')
}

function renderLedger(openObjections) {
  if (openObjections.length === 0) return '## Open objections\n\n_(none)_'
  return `## Open objections

Use these ids verbatim in \`objection_updates\`.

${openObjections
  .map((o) => `- \`${o.id}\` [${o.severity}, raised by ${o.author} in round ${o.raised_round}] ${o.claim}`)
  .join('\n')}`
}
