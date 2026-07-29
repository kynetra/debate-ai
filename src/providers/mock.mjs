import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Scripted provider. Reads an array of payloads from the file named by
 * DEBATE_MOCK_SCRIPT and returns them in order.
 *
 * The whole state machine -- sealing, the fold, admission, convergence, the
 * rendered document -- is exercised through this without a network call or a
 * token of quota. It also makes the failure paths testable, which live calls
 * never would: a provider that returns garbage, or an empty response, or a
 * critic that tries to close the author's objections.
 */
export const name = 'mock'

/**
 * The cursor lives in a file, not in memory.
 *
 * Every subcommand is its own process -- that is the whole point of holding
 * state on disk -- so an in-memory counter would hand out the first response
 * forever and the scripted debate would never advance.
 */
const cursorPath = () => `${process.env.DEBATE_MOCK_SCRIPT}.cursor`

export function check() {
  return process.env.DEBATE_MOCK_SCRIPT
    ? { ok: true, models: ['mock'] }
    : { ok: false, detail: 'DEBATE_MOCK_SCRIPT is not set' }
}

export function reset() {
  if (process.env.DEBATE_MOCK_SCRIPT) rmSync(cursorPath(), { force: true })
}

export function call({ prompt }) {
  const path = process.env.DEBATE_MOCK_SCRIPT
  if (!path) throw new Error('the mock provider needs DEBATE_MOCK_SCRIPT pointing at a script file')

  const script = JSON.parse(readFileSync(path, 'utf8'))
  const cursor = existsSync(cursorPath()) ? Number(readFileSync(cursorPath(), 'utf8')) : 0
  if (cursor >= script.length)
    throw new Error(`the mock script ran out after ${script.length} responses`)

  const step = script[cursor]
  writeFileSync(cursorPath(), String(cursor + 1), 'utf8')

  if (step.throw) {
    const error = new Error(step.throw)
    error.name = 'ProviderError'
    throw error
  }

  return {
    payload: step.payload ?? step,
    raw: JSON.stringify(step, null, 2),
    usage: step.usage ?? {
      input_tokens: prompt.length >> 2,
      output_tokens: 100,
      thinking_tokens: 0,
      total_tokens: (prompt.length >> 2) + 100,
    },
    conversation_id: `mock-${cursor + 1}`,
  }
}
