# debate

**English** · [Español](README.es.md)

Submit any subject — a design, a document, a diff — to an adversarial debate between two
models from different families, under a deterministic protocol, and get a decision document
with the objections and how each one was resolved.

> **Status: v0.1.3 — it works, low mileage.** Three real debates converged against Gemini
> 3.1 Pro via Antigravity CLI: a .NET payments architecture decision, an offline-sync
> decision in Flutter, and a code review of this repo's own chronology code. 67 tests, zero
> dependencies, installed and verified as a plugin.
>
> What it doesn't have yet is mileage. **One counterpart tested** (`agy`). The `file:` and
> `glob:` subject sources have only ever run against the mock provider. And using it for
> real found 12 defects across two sessions — each fixed with a regression test — so assume
> more are left: if something breaks, it is most likely on a path nobody has walked yet.

---

## The problem

Asking a model to review its own proposal is useless: hand it your design, ask whether it's
good, and it says yes. Putting two models in a "debate" with no structure is useless too:
they politely converge in three turns and hand you a manufactured consensus worth no more
than one model's answer.

`debate` attacks both with the same idea: **take away from the models every decision a
model should not be making.**

| Deterministic (the engine) | Probabilistic (the models) |
|---|---|
| State transitions and round number | Content of proposals and objections |
| Hard stops: rounds, budget, timeout | Qualitative weighing of criteria |
| Schema validation of every turn | Research and evidence gathering |
| Admissibility of every objection | Writing the document |
| Convergence condition | — |
| Score arithmetic | — |

**No model decides whether the debate is over.** The engine decides that, by reading the
artifacts on disk. A loop that always converges is broken, and a loop whose stopping
criterion is evaluated by an LLM always converges.

---

## How it works

Two shapes of debate. The engine knows no domain: it has no idea what an architecture
decision is, or a code review, or a process document.

| Shape | When | Round 0 |
|---|---|---|
| `produce` | there is no artifact yet, it has to be created | both propose **blind**, then converge |
| `validate` | something is already on the table | the critic attacks it, the author defends or amends |

The subject is simply material, and the only thing that varies is how it gets collected —
`text:`, `file:`, `diff:`, `glob:`. Collecting it is deterministic: the engine does it, not
a model.

```
              produce                         validate
              ───────                         ────────
                init ─────────────────────────── init
                  │                               │
                  ▼        (context.md)           ▼
            criteria_frozen                 criteria_frozen
                  │                               │
      blind ──────▼                               │
               sealed    ← critic's r0,           │
                  │        sealed                 │
     submit ──────▼                               │
              revealed   ← released               │
                  │                               │
                  └──────────────┬────────────────┘
                                 ▼
        ┌──────────────▶ awaiting_critic
        │                        │ turn
   submit                        ▼
        └───────────────  awaiting_author
                                 │ close
                                 ▼
                              closed
```

Every subcommand is one transition: it reads the state from disk, checks that it is legal,
does its work, writes, and exits. A command run in an illegal state fails with no effect.
There is no loop, no background process, no memory outside the files.

### The blind round 0

In `produce`, the critic generates its proposal **without seeing the author's**, reading
only the context. Without this you get anchoring, and the debate is theater.

The blindness is bidirectional and does not depend on hiding files — it comes from
ordering: the critic runs first, when nothing of the author's exists on disk yet, and its
output stays **sealed** until the author submits theirs. Only then is it revealed.

The side effect is the most useful part: **the points where the two blind proposals differ
are the exact map of what has to be decided.** Where they agree, there is no debate to
have.

### Objection admissibility

The validator enforces it, not the model's good will. An objection marked `blocker` that
does not meet the policy is **automatically downgraded to `minor`** and flagged as such in
the final document.

| Policy | An objection is admissible if it carries | Used for |
|---|---|---|
| `external` | `evidence_url` + `real_world_use` + `alternative` | when only real-world evidence counts |
| `local` | `location` (`file.ext`, optionally `:line`) + `failure_scenario` + `alternative` | reviewing code or a diff |
| `both` | at least one of the two | **default** for designs and documents |

`external` is what turns generic "best practices" into verifiable arguments: you have to
name an organization or a project that runs it in production. **Nobody gets to block with
rhetoric.**

Even so, `both` is the default for design debates, and the reason came out of a real
debate. Under `external`, a blocker demands a URL — but a structural objection about code
(*"this port leaks the web framework into the domain"*) is a verifiable fact that lives in
no blog post. Requiring a link there kills correct arguments along with the hand-waving.
`both` still demands grounding: external evidence **or** a localized failure. What it does
not demand is a hyperlink.

### Objection lifecycle

Turns are immutable. An objection's state is not a field that gets overwritten: it is a
**fold** over the turns in chronological order. Whoever raised an objection closes it by
emitting an `objection_update` in a later turn.

An update against someone else's objection is discarded in the fold. **Only the author can
close their own** — and not because the prompt asks for it, but because the algorithm
ignores anything else.

### Convergence

`agreed` is only marked if all three hold:

1. The author's last turn has `verdict: agree`
2. The critic's last turn has `verdict: agree`
3. Zero open `blocker` objections according to the fold

Anything else is `escalated`. **There is no code path that produces silent agreement.**
When the rounds run out with blockers still open, consensus is not forced: the opposing
positions are recorded and a human decides.

---

## Frozen criteria

This is the central concept. An explicit, weighted list of **what "better" means for this
particular decision**, written **before any proposal exists**, and immutable for the rest
of the run.

```markdown
## Constraints (pass / fail)
- Meets PCI-DSS SAQ-A
- Introduces no new message bus

## Criteria (sum to 100)
- Cost of adding the 2nd gateway                30
- Blast radius of a production failure          25
- Fit with the current stack                    20
- Maintainable by a dev with no PSP context     15
- Operating cost over 2 years                   10
```

### Why they exist

**1. Without criteria, "the best option" is undefined.** Two models optimize different
things without telling you — one elegance, the other time-to-market — and their
disagreement is unresolvable because they are not measuring the same thing. The debate
drifts into aesthetics and whoever writes more prettily wins.

**2. Criteria written *afterwards* accommodate the answer.** This is the deeper reason. If
you can edit them once the proposals are on the table, you will tilt them — without
meaning to — toward the one you already liked. It is moving the goalposts after the shot.
Freezing them beforehand is the only mechanism that prevents it, and it is borrowed from an
idea that works: **preregistration** in research, where you declare what you are going to
measure before looking at the data, precisely because afterwards it is too late to be
impartial.

**3. They turn a diffuse disagreement into a tractable one.** With no weights, "I disagree"
leads nowhere. With weights: *"I rank reversibility above operating cost and you don't."*
That is a discussion you can actually have, and one a human arbitrates in thirty seconds.

**4. They are half of the answer you will come looking for in two years.** The document
does not only say what was decided: it says **what it was being optimized against.** Plenty
of decisions that look bad today were correct under criteria that no longer hold. Without
the criteria on record you cannot tell "we were wrong" from "the context changed" — and
those are very different things.

### Constraints ≠ criteria

|  | What it is | How it's evaluated | If it fails |
|---|---|---|---|
| **Constraint** | hard requirement | pass / fail | **automatic blocker** |
| **Criterion** | trade-off | 0–10 × weight | lowers the score |

*"Must meet PCI-DSS"* is not a criterion with weight 25 — there is no such thing as being
60% PCI compliant. It is a constraint, and a proposal that violates it does not "score
low": it is disqualified. Put it in as a weighted criterion and an illegal proposal can win
by making up the difference in the other rows.

### What makes a good criterion

**It names a consequence, not a technique.**
✅ *"Cost of adding the 2nd gateway"*
❌ *"Degree of decoupling via dependency inversion"* — that is not a criterion, it is the
answer disguised as a question. You already decided, and the debate is a formality.

**It discriminates.** If every option scores about the same, it is not a criterion: it is a
constraint or an ornament. *"Maintainability"* on its own does not discriminate;
*"maintainable by a dev with no prior payment-gateway experience"* does.

**It is observable.** Someone else should be able to score it and land in roughly the same
place.

**There are four to six.** With twelve criteria worth eight points each, none dominates and
the weights stop meaning anything. Scarcity is what makes them tell the truth.

### On the weights and the score

Summing to 100 is not bureaucracy: it forces the real conversation. Raising one means
lowering another, and that is where you find out what you actually care about.

Now, honestly about the final number: **the weighted score is not a measurement.** Each
side scores 0–10 per criterion, the engine multiplies by the weights — the arithmetic is
deterministic, no model does it — and out comes a total. That total **decides nothing.**

Its value is in the **deltas**: where the two sides score the *same* option very
differently, that is where the real disagreement is, pinned to a named criterion instead of
floating in three paragraphs of prose. **It is a disagreement locator, not a judge.**

### What "frozen" means in practice

It is not a promise, it is a mechanism:

1. On freeze, the **hash of `context.md`** is computed and stored in `state.json`.
2. The hash is verified on every transition. If the file changed, **the run refuses to
   continue**.
3. Both sides receive the **identical text** of the criteria, in every prompt.
4. No model can propose changing them mid-run.

### The escape hatch

Freezing cannot mean *"keep measuring with the wrong ruler."* Sometimes the debate reveals
that the criteria were wrong — that you forgot about PCI. A model can raise a
**`criteria_challenge`**, and that is not just another objection: it **aborts the run** with
status `criteria_rejected`. It is not folded into the debate, not negotiated, not patched.

To fix the criteria you have to **throw the debate away and start over.**

That is deliberate. Changing the criteria is never impossible, but it is always expensive
and always visible. If it were cheap it would be the back door through which problem #2
returns. And since a debate is three calls and ten minutes, the cost is real but bearable.

### Who writes them

In `produce`, the author drafts them from the subject and the repository, and **shows them
to you to confirm or edit**. That moment is the point of no return. In `validate` they are
frozen automatically and printed in the output: if it optimized for the wrong thing, you
see it in the document and relaunch.

---

## What it produces

On close, two artifacts:

- **`decision.md`** — readable. Subject, criteria with their weights, each side's final
  position, the weighted score, and the full table of objections **including the discarded
  ones and why**. If it escalated, the unresolved opposing positions.
- **`result.json`** — for whatever process comes next, which should not have to parse
  markdown.

The engine exits **0 on `agreed` and 2 on `escalated`**, so you can chain it without
reading anything.

The real output is not the debate: it is **the table of discarded objections and the reason
each was discarded.** That is what answers the question two years from now, when someone
wants to know why the obvious option wasn't used. That is why the document is always
generated, even without agreement.

---

## Persistence

Two different things not to be confused:

| | What it is | Where | Lifetime |
|---|---|---|---|
| **Working state** | `state.json`, turns, log, prompts, raw outputs | `.debate/<slug>/` | disposable |
| **Output** | `decision.md`, `result.json` | right there, or wherever you say with `--out` | yours |

```
.debate/<slug>/
  state.json        current node + counters. Only the engine writes it
  context.md        the frozen criteria. Written once
  subject/          the materialized subject — snapshot taken at init
  .held/            sealed round 0 output (produce only)
  rounds/
    r0-critic.json  turns. Immutable once written
    r0-author.json
    *.prompt.md     what was sent to the critic, verbatim
    *.raw           what it returned, untouched
  bus.jsonl         append-only log of transitions
  decision.md       ┐ only on close
  result.json       ┘
```

**The subject is frozen at `init`.** For `diff:` a snapshot is stored: you keep committing
during the debate and the debate keeps being against the same thing. Without this, the
critic objects in round 1 to code that no longer exists in round 2, and nothing it said is
verifiable.

**`state.json` is a cache, not the truth.** The truth is the turns and the log, and
everything in `state.json` is derivable from them. Deriving it is manual for now — there is
no `debate repair` yet. What does work: if the session dies in round 2, `debate status`
tells you the exact state and what the next command is.

`init` over an existing slug **deletes the directory and starts clean**, archiving nothing —
unless there is a half-finished debate, the one case where it asks. Nothing is committed by
default: `.debate/` self-ignores and `decision.md` is deleted with `rm` once you've consumed
it.

---

## Installation

From Claude Code:

```
/plugin marketplace add kynetra/debate-ai
/plugin install kynetra-debate@kynetra
```

To try it without publishing anything, the marketplace also accepts a local path:

```
/plugin marketplace add /path/to/debate-ai
/plugin install kynetra-debate@kynetra
```

User level: install once and it exists in all your projects. The engine is vendored inside
the plugin — **no `npm install`, no dependencies, no global binary, no PATH**. The only
per-project thing is what it generates.

### Requirements

- **Node 22 or newer** (it uses `fs.globSync`).
- **The counterpart's CLI installed, on the PATH and authenticated.** With the default
  adapter that is [Antigravity CLI](https://antigravity.google) (`agy`). There is nothing
  to configure in the project: it is enough that `agy models` answers and that the
  configured model shows up in that list.
- **Git**, only for `--source diff:`.

Provider quota is each person's own. A debate consumes three calls on the happy path and
six as a ceiling, so when you spread it across a team **each person needs their own
authenticated installation** — the plugin cannot solve that for them.

The engine always invokes the counterpart with `--mode plan`, so it **cannot write to your
repository** even though it gets read access in order to ground its objections.

Check the installation with:

```
node "${CLAUDE_PLUGIN_ROOT}/bin/debate.mjs" doctor
```

## Usage

There are no commands to learn. You tell Claude Code what you need:

> *"I need to decide how to implement payments in .NET, decoupled from the gateway"*
> *"review this branch's changes before I open the PR"*
> *"validate `docs/onboarding-process.md`"*

The shape, the subject and the evidence policy are inferred. You only get asked when the
ambiguity is substantive — *"do I review the payments code that already exists, or propose
a redesign?"* — never about syntax.

The flags exist and are stable, because they are the engine's contract: they are what makes
a run reproducible, testable, and callable from CI with no human in front of it.

### Configuration

Nothing has to be configured to run: every knob has a default. Precedence is **defaults →
`debate.config.json` in the project root → environment → CLI flags**, later winning. An
unknown key in the file is an error rather than silently ignored — a typo in a budget or a
round cap is exactly the kind of thing you find out about too late.

| Key | Default | Environment | Flag |
|---|---|---|---|
| `home` | `.debate` | `DEBATE_HOME` | `--home` |
| `provider` | `agy` | `DEBATE_PROVIDER` | `--provider` |
| `model` | `gemini-3.1-pro-high` | `DEBATE_MODEL` | `--model` |
| `effort` | `high` | `DEBATE_EFFORT` | — |
| `timeout` | `5m` per call — `90s`, `5m`, `1h` | `DEBATE_TIMEOUT` | — |
| `max_rounds` | `3` | `DEBATE_MAX_ROUNDS` | `--rounds` |
| `budget` | `6` provider calls, a hard cap | `DEBATE_BUDGET` | `--budget` |
| `max_repairs` | `1` retry when a payload does not validate | — | — |
| `output_language` | `auto`, which reads the language of `context.md` — `es` or `en` to force it | `DEBATE_LANG` | `--lang` |
| `subject_max_bytes` | `16000` | — | — |
| `subject_max_lines` | `600` | — | — |

Raising the subject limits is almost always the wrong move: the subject travels inside every
prompt, and a prompt has to fit in a single command-line argument. Narrow the subject
instead.

The rest are per-run flags, not configuration, because they describe one debate:

| Flag | Where | What it does |
|---|---|---|
| `--shape produce\|validate` | `init` | which form of debate |
| `--source text:\|file:\|diff:\|glob:` | `init` | how the subject is collected |
| `--evidence external\|local\|both` | `init` | overrides the policy inferred from the source |
| `--slug <name>` | any | names the run; otherwise it is derived from the subject, and later commands read `.debate/.current` |
| `--force` | `init` | wipe a half-finished run without asking |
| `--out <path>` | `init` | where `close` writes `decision.md` — given at `init` and remembered, not passed to `close` |

To exercise the protocol without spending quota, point the engine at the mock provider and
a script holding the critic's turns in order:

```bash
DEBATE_PROVIDER=mock DEBATE_MOCK_SCRIPT=./script.json node bin/debate.mjs turn
```

---

## An honest limitation

The counterpart is not an identical peer. Its value is in **objection recall**: it finds
holes the author was never going to find alone, because it comes from a different corpus
and different biases. **It is not a judge.** The final weighing and the signature on the
document are still yours.

And don't put a model from the same family on the other side to "level the field": that
would be one family arguing with itself. Family diversity is the whole point.
