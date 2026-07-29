/**
 * The state machine.
 *
 * It is not a loop, and that is deliberate: one of the two debaters is the
 * process invoking this. A participant cannot wait for itself inside a while.
 * So the run is a set of subcommands over state held on disk -- which also
 * means a dropped session resumes exactly where it stopped, and no participant
 * is ever also the thing keeping score.
 */

export const PHASES = [
  'init',
  'criteria_frozen',
  'sealed',
  'revealed',
  'awaiting_critic',
  'awaiting_author',
  'closed',
]

const AFTER_FREEZE = ['criteria_frozen', 'sealed', 'revealed', 'awaiting_critic', 'awaiting_author']

/** Each rule: which phases allow the command, and what phase it leaves behind. */
const TRANSITIONS = {
  freeze: [{ from: ['init'], to: 'criteria_frozen' }],
  blind: [{ from: ['criteria_frozen'], to: 'sealed', shape: 'produce' }],
  submit: [
    // Round 0 of `produce`: submitting is what unseals the critic's proposal.
    { from: ['sealed'], to: 'revealed', shape: 'produce' },
    // `validate` has nothing to unseal -- the subject is already on the table.
    { from: ['criteria_frozen'], to: 'awaiting_critic', shape: 'validate' },
    { from: ['awaiting_author'], to: 'awaiting_critic' },
  ],
  turn: [{ from: ['revealed', 'awaiting_critic'], to: 'awaiting_author' }],
  close: [{ from: AFTER_FREEZE, to: 'closed' }],
}

export class IllegalTransition extends Error {
  constructor(command, state) {
    super(
      `'${command}' is not available from phase '${state.phase}'.\n` +
        `Next step: ${nextStep(state).command}`
    )
    this.name = 'IllegalTransition'
  }
}

/** @returns {string} the phase the command leaves behind */
export function assertTransition(command, state) {
  const rules = TRANSITIONS[command]
  if (!rules) throw new Error(`unknown command '${command}'`)

  const rule = rules.find(
    (r) => r.from.includes(state.phase) && (!r.shape || r.shape === state.shape)
  )
  if (!rule) throw new IllegalTransition(command, state)
  return rule.to
}

export function canTransition(command, state) {
  try {
    assertTransition(command, state)
    return true
  } catch {
    return false
  }
}

/**
 * What `status` prints after a crash. The point of keeping state on disk is
 * that this answer never depends on anyone remembering the conversation.
 */
export function nextStep(state) {
  const roundsLeft = state.round < state.max_rounds
  const budgetLeft = state.calls_used < state.budget

  switch (state.phase) {
    case 'init':
      return {
        command: `review the criteria in context.md, then run 'debate freeze'`,
        detail: 'They are frozen at that point and cannot change for the rest of the run.',
      }
    case 'criteria_frozen':
      return state.shape === 'produce'
        ? {
            command: `debate blind`,
            detail: 'The critic proposes first, sealed. Do not write your proposal yet.',
          }
        : { command: `debate submit <turn.json>`, detail: 'State the position being validated.' }
    case 'sealed':
      return {
        command: `debate submit <turn.json>`,
        detail:
          "The critic's proposal is sealed and stays unreadable until you submit yours. " +
          'Write it without looking.',
      }
    case 'revealed':
    case 'awaiting_critic':
      if (!roundsLeft) return { command: `debate close`, detail: `round limit (${state.max_rounds}) reached.` }
      if (!budgetLeft) return { command: `debate close`, detail: `call budget (${state.budget}) spent.` }
      return { command: `debate turn`, detail: "The critic's turn." }
    case 'awaiting_author':
      return {
        command: `debate submit <turn.json>`,
        detail: 'Concede each objection or rebut it with evidence. Or close.',
      }
    case 'closed':
      return { command: `done`, detail: `status: ${state.status}` }
    default:
      return { command: `debate status`, detail: `unrecognized phase '${state.phase}'` }
  }
}

/** Hard stops the models do not get a say in. */
export function exhausted(state) {
  if (state.round >= state.max_rounds) return `round limit reached (${state.max_rounds})`
  if (state.calls_used >= state.budget) return `call budget spent (${state.budget})`
  return null
}
