---
description: Debate something against a model from another family and produce a decision document
argument-hint: [what to debate — a question, a file, a branch, or nothing to be asked]
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
---

Run the `debate` skill on: $ARGUMENTS

Work out the shape and the source yourself from that description and from the repository —
`produce` when there is no artifact yet, `validate` when something already exists. Do not
ask the user about flags. If `$ARGUMENTS` is empty, ask what they want debated.
