---
name: debate
description: >
  Submit something to an adversarial debate against a model from another family and
  produce a decision document. Two shapes: `produce` when there is no artifact yet and one
  has to be designed, `validate` when something already exists and should be attacked --
  a design, a process document, a spec, a branch diff, a schema. Use ONLY when the user
  asks for it explicitly ("debate this", "contrast this decision", "have two models review
  my branch", "/debate"). Do NOT use for ordinary architecture questions, for reviewing
  code on your own, or because a task merely sounds important. Each run spends real
  provider quota.
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Debate

You run a deterministic protocol by calling a CLI. **Do not improvise the loop.** The
engine decides the rounds, validates every turn, applies the admission rules and
determines convergence. You are one of the two debaters — never also the referee.

```
node "${CLAUDE_PLUGIN_ROOT}/bin/debate.mjs" <command>
```

Run `debate doctor` first if anything looks wrong; it checks the provider and the model.

## 1. Work out the invocation yourself

The user describes a need in their own words. **Never make them think about flags.**

| What they say | shape | source |
|---|---|---|
| "how should I implement X", "what's the best way to" | `produce` | `text:` (the problem, distilled) |
| "review / validate `docs/thing.md`" | `validate` | `file:docs/thing.md` |
| "review my branch", "the changes", "this PR" | `validate` | `diff:<base>..HEAD` |
| "review the billing domain" | `validate` | `glob:src/Billing/**/*.cs` |

The evidence policy, the slug, the rounds, the budget, the model and the output language
are derived or defaulted. Never ask about any of them.

Read the repository before writing anything: the stack, the conventions, the constraints
that actually apply. For `diff:`, work out the base branch from git rather than assuming
`main`.

### Ask at most one question, and only about substance

Use `AskUserQuestion` only when the ambiguity is real:

- **"review the payment system"** — validate the code that exists, or design a
  replacement? No honest inference settles it. Ask.
- **The diff base is genuinely unclear** — detached HEAD, no default branch, several
  plausible bases. Ask.
- **The subject is enormous** — do not ask an open question, propose a narrower scope.

Never ask "do you want shape produce or validate?". A three-step questionnaire is worse
than the flag it replaced.

## 2. Write the context, not the answer

`init` leaves a scaffold at `.debate/<slug>/context.md`. Fill in the problem, the real
constraints taken from the repo, what is out of scope, the pass/fail constraints, and four
to six weighted criteria summing to 100.

**The single most important rule in this skill: `context.md` must not contain a solution.**
Writing "use the Adapter pattern" there anchors the entire debate and makes round 0
theatre. Name consequences, never techniques.

Constraints and criteria are different things. A constraint is pass/fail and violating it
is an automatic blocker; a criterion is a tradeoff scored 0–10. "Must be PCI-DSS
compliant" is a constraint, not a criterion weighted 25.

Put the section headings in the marked form — `## Constraints (pass/fail)` and
`## Criteria (sum to 100)` — so a prose section like "Real constraints of the project"
is not mistaken for a list of gates.

Then:

- **`produce`** — show the user the criteria and their weights and get confirmation before
  freezing. They are frozen at that point and cannot change. It costs them 30 seconds and
  it is the only moment where a wrong yardstick is cheap to fix.
- **`validate`** — freeze without asking. The criteria are printed in the output; if it
  optimized for the wrong thing, the user sees it and reruns.

## 3. Run the protocol

```bash
debate init --shape produce --source "text:…"   # or validate/file:/diff:/glob:
# fill in .debate/<slug>/context.md, confirm with the user if produce
debate freeze
debate blind          # produce only: the critic proposes first, sealed
# now write your own proposal and submit it
debate submit turn.json
debate turn           # the critic's turn
debate submit turn.json
debate close
```

`debate status` always prints the exact next command. If the session dropped, read it
rather than reconstructing from memory.

### Round 0 is blind, in both directions

After `blind`, **write your proposal before reading anything the critic produced.** The
engine seals it and enforces the ordering, but do not go looking for the sealed file. The
whole value of round 0 is two independent designs; where they differ is the map of what
actually has to be decided.

For `validate`, your round-0 turn states what the subject was trying to do — derive it
from the commits and the diff. Do not ask the user.

### Writing a turn

A turn is JSON matching `${CLAUDE_PLUGIN_ROOT}/schema/turn.model.json`. Write it to a
scratch file and pass it to `submit`.

- Enum values and property names are canonical English. Free text follows the debate's
  output language.
- Do not invent objection ids or a round number; the engine stamps them.
- A `blocker` needs a concrete `alternative` plus, depending on the policy, either
  `evidence_url` + `real_world_use` or `location` + `failure_scenario`. Without them the
  engine silently demotes it to `minor` and marks it in the document. You cannot block
  with rhetoric either.
- Close your own objections with `objection_updates`, using the ids the engine assigned.
  You cannot close the critic's — an update to someone else's objection is discarded.

### Replying to a critique

For every objection: concede it and **actually amend your proposal**, or rebut it with
evidence. Ignoring one is not an option.

**Do not set `verdict: agree` to end the conversation politely.** A recorded disagreement
is worth more than a manufactured consensus, and the document is designed to carry it.
Equally, do not leave a blocker of yours open out of inertia when it has been answered.

## 4. Close and hand it over

`close` writes `decision.md` and `result.json` and exits **0 for `agreed`, 2 for
`escalated`** — the non-zero exit is intentional, so present it as a result, not a
failure.

- **`agreed`** — summarize the converged position and point at the document. Mention any
  objection still open: `major` and `minor` ones do not block, and they are exactly the
  things worth flagging.
- **`escalated`** — present the opposing positions and the unresolved blockers. **Do not
  decide for the user.**
- **`criteria_rejected`** — a participant argued the frozen criteria cannot measure the
  decision. Explain what was missing and offer to start a fresh debate with corrected
  criteria. They cannot be changed inside a run.

The output the user actually keeps is the table of objections, including the discarded
ones and why.

**Always end by giving the absolute path to `decision.md`, on its own line.** `close`
prints it, but repeat it in your own closing message: the user has to be able to open the
document and read it in full without asking where it went, and a relative path is useless
once the shell has moved on. Summarize what was decided and what is still open, then give
the path. Do not paste the whole document.

## Working state

Everything lives in `.debate/<slug>/` and is disposable — it self-ignores from git, and a
new `init` on the same slug wipes it. `decision.md` lives there too: if the user wants it
kept, use `--out <path>` or copy it out. Nothing is committed by default and nothing
obliges the user to keep it.

## Budget

Three provider calls in the happy path, six by default at most. If the budget runs out,
close and escalate rather than raising it silently.
