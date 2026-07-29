/**
 * Parses context.md into the frozen yardstick.
 *
 * Two sections, and the distinction between them is load-bearing:
 *   - constraints are pass/fail; violating one is an automatic blocker
 *   - criteria are tradeoffs, scored 0..10 and weighted, summing to 100
 * Mixing them lets a proposal that violates a hard requirement win on points.
 */

const CONSTRAINT_HEADING = /^#{1,6}\s*.*(restricci|constraint|requisito duro|hard requirement)/i
const CRITERION_HEADING = /^#{1,6}\s*.*(criterio|criteria)/i
const ANY_HEADING = /^#{1,6}\s/

// A heading is "marked" when it declares what the section is for. This matters
// because context.md legitimately contains prose sections whose titles collide:
// "Restricciones reales del proyecto" is background, not a list of pass/fail
// gates, and reading it as one would turn five descriptive bullets into five
// automatic blockers. When any marked heading exists, only marked headings open
// a section; an unmarked one is only trusted when there is nothing better.
const CONSTRAINT_MARK = /pasa\s*\/?\s*no\s*pasa|no\s*pasa|pass\s*\/?\s*fail|hard requirement/i
const CRITERION_MARK = /suman?\s*100|sum(?:ming)?\s*to\s*100|\b100\b|peso|weight/i
const BULLET = /^\s*[-*]\s+(.+?)\s*$/

// Two or more spaces, an em dash, a pipe or a colon before the number. Tried
// first so a label like "Coste operativo a 2 anos" keeps its 2.
const WEIGHTED_STRICT = /^(.*?)(?:\s{2,}|\s*[—–|:]\s*)(\d{1,3})$/
const WEIGHTED_LOOSE = /^(.*?)\s+(\d{1,3})$/

export function parseContext(markdown) {
  const constraints = []
  const rawCriteria = []
  let section = null

  const lines = markdown.split(/\r?\n/)
  const headings = lines.filter((line) => ANY_HEADING.test(line))
  const opensConstraints = sectionMatcher(headings, CONSTRAINT_HEADING, CONSTRAINT_MARK)
  const opensCriteria = sectionMatcher(headings, CRITERION_HEADING, CRITERION_MARK)

  for (const line of lines) {
    if (ANY_HEADING.test(line)) {
      if (opensConstraints(line)) section = 'constraints'
      else if (opensCriteria(line)) section = 'criteria'
      else section = null
      continue
    }
    if (!section) continue

    const bullet = BULLET.exec(line)
    if (!bullet) continue
    const text = bullet[1].trim()
    if (!text) continue

    if (section === 'constraints') {
      constraints.push(stripTicks(text))
      continue
    }

    const match = WEIGHTED_STRICT.exec(text) ?? WEIGHTED_LOOSE.exec(text)
    if (!match) {
      throw new Error(
        `criterion without a weight: "${text}"\n` +
          `Every criterion needs one, and they must sum to 100. Write it as:\n` +
          `  - ${text}   25`
      )
    }
    const label = stripTicks(match[1].trim())
    if (!label) throw new Error(`criterion with a weight but no label: "${text}"`)
    rawCriteria.push({ label, weight: Number(match[2]) })
  }

  const criteria = assignKeys(rawCriteria)
  validate(constraints, criteria)
  return { constraints, criteria, language: detectLanguage(markdown) }
}

function sectionMatcher(headings, topic, mark) {
  const anyMarked = headings.some((h) => topic.test(h) && mark.test(h))
  return (line) => topic.test(line) && (!anyMarked || mark.test(line))
}

function stripTicks(text) {
  return text.replace(/^[`"']|[`"']$/g, '').trim()
}

/**
 * Keys are what the models put in `scores`, so they are derived here and then
 * handed to both sides verbatim in the prompt. Deriving them from the label
 * keeps context.md human-writable.
 */
function assignKeys(items) {
  const seen = new Map()
  return items.map(({ label, weight }) => {
    const base = slugify(label) || 'criterion'
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { key: count === 1 ? base : `${base}-${count}`, label, weight }
  })
}

export function slugify(text, maxWords = 5) {
  const words = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  return words.slice(0, maxWords).join('-').slice(0, 48)
}

function validate(constraints, criteria) {
  if (criteria.length === 0)
    throw new Error('context.md has no criteria. Without them "the best option" is undefined.')

  if (criteria.length > 8)
    throw new Error(
      `${criteria.length} criteria is too many. With a dozen at eight points each, none ` +
        `dominates and the weights stop meaning anything. Use four to six.`
    )

  const total = criteria.reduce((sum, c) => sum + c.weight, 0)
  if (total !== 100) {
    const lines = criteria.map((c) => `  ${String(c.weight).padStart(3)}  ${c.label}`).join('\n')
    throw new Error(
      `criteria weights sum to ${total}, not 100:\n${lines}\n` +
        `Summing to 100 is what forces the real conversation: raising one means lowering another.`
    )
  }

  for (const c of criteria) {
    if (c.weight <= 0) throw new Error(`criterion "${c.label}" has weight ${c.weight}`)
  }

  for (const text of constraints) {
    if (/\d+\s*$/.test(text))
      throw new Error(
        `constraint "${text}" looks like it carries a weight. Constraints are pass/fail, ` +
          `not tradeoffs -- if it is weightable, move it to the criteria section.`
      )
  }
}

const SPANISH_MARKERS =
  /\b(el|la|los|las|de|del|que|para|con|una|por|sin|como|debe|si no|entre|sobre)\b/gi
const ENGLISH_MARKERS = /\b(the|of|to|and|for|with|that|must|should|from|between|about)\b/gi

/** Only consulted when output_language is 'auto'. Cheap on purpose. */
export function detectLanguage(text) {
  const es = (text.match(SPANISH_MARKERS) ?? []).length
  const en = (text.match(ENGLISH_MARKERS) ?? []).length
  return es > en ? 'es' : 'en'
}
