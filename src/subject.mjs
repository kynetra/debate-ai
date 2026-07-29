import { spawnSync } from 'node:child_process'
import { existsSync, globSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { slugify } from './criteria.mjs'
import { sha256 } from './store.mjs'

/**
 * Materializes whatever is being debated into a snapshot.
 *
 * Gathering the subject is deterministic on purpose -- a model never decides
 * what is under discussion. And the snapshot is taken once, at init: you keep
 * committing while the debate runs, and the debate stays about the same text.
 * Without that, the critic objects in round 1 to code that no longer exists by
 * round 2, and nothing it said can be checked.
 */

export class SubjectTooLarge extends Error {
  constructor(what, limits, actual) {
    super(
      `the subject is too large: ${actual}.\n` +
        `Limit: ${limits.subject_max_lines} lines / ${limits.subject_max_bytes} bytes.\n` +
        `A debate against ${what} produces generalities, not verifiable objections, and the ` +
        `subject has to fit inside every prompt. Narrow it:\n` +
        `  - add a pathspec: --source "diff:main..HEAD -- src/payments"\n` +
        `  - one module or one layer instead of the whole tree\n` +
        `  - a single commit range rather than a long-lived branch\n` +
        `  - the section of the document actually in question`
    )
    this.name = 'SubjectTooLarge'
  }
}

export function parseSource(spec) {
  const match = /^(text|file|diff|glob):([\s\S]+)$/.exec(spec ?? '')
  if (!match)
    throw new Error(
      `source must look like text:… file:… diff:… or glob:… — got '${spec ?? ''}'`
    )
  return { kind: match[1], value: match[2].trim().replace(/^["']|["']$/g, '') }
}

/**
 * Inferred from what is being debated, overridable. Never asked of the user.
 *
 * `text:` gets `both` rather than `external` on evidence from a real run: under
 * `external` a blocker needs a URL, and a structural objection about code -- "this
 * port leaks the web framework into the domain" -- is a verifiable fact that
 * lives in no blog post. Demanding a link there kills correct arguments along
 * with the hand-waving. `both` still demands grounding, just not a hyperlink.
 */
export function defaultEvidencePolicy(kind) {
  return { text: 'both', file: 'both', diff: 'local', glob: 'local' }[kind]
}

export function deriveSlug({ kind, value }, cwd) {
  switch (kind) {
    case 'text':
      return slugify(value, 6) || 'debate'
    case 'file':
      return slugify(basename(value).replace(/\.[^.]+$/, ''), 6) || 'document'
    case 'diff':
      return `review-${slugify(value.replace(/\.\.\.?/g, '-to-'), 6) || currentBranch(cwd) || 'diff'}`
    case 'glob':
      return `review-${slugify(value.replace(/[*/]+/g, ' '), 5) || 'files'}`
    default:
      return 'debate'
  }
}

/**
 * @returns {{files: Array<{name: string, contents: string}>, meta: object}}
 */
export function materialize(source, { cwd, limits }) {
  const files = gather(source, cwd)
  const combined = files.map((f) => f.contents).join('\n')
  const lines = combined.split('\n').length
  const bytes = Buffer.byteLength(combined, 'utf8')

  if (bytes > limits.subject_max_bytes || lines > limits.subject_max_lines) {
    throw new SubjectTooLarge(
      files.length > 1 ? `${files.length} files` : 'this much text',
      limits,
      `${lines} lines, ${bytes} bytes`
    )
  }
  if (bytes === 0) throw new Error(`the subject resolved to nothing: ${source.kind}:${source.value}`)

  return {
    files,
    meta: {
      source: `${source.kind}:${source.value}`,
      sha256: sha256(files.map((f) => `--- ${f.name} ---\n${f.contents}`).join('\n')),
      bytes,
      lines,
      file_count: files.length,
    },
  }
}

function gather(source, cwd) {
  switch (source.kind) {
    case 'text':
      return [{ name: 'statement.md', contents: source.value.trim() + '\n' }]

    case 'file': {
      const path = resolve(cwd, source.value)
      if (!existsSync(path)) throw new Error(`no such file: ${source.value}`)
      return [{ name: basename(path), contents: readFileSync(path, 'utf8') }]
    }

    case 'diff':
      return [{ name: 'changes.patch', contents: gitDiff(source.value, cwd) }]

    case 'glob': {
      const matches = globSync(source.value, { cwd })
        .filter((rel) => statSync(join(cwd, rel)).isFile())
        .sort()
      if (matches.length === 0) throw new Error(`the glob matched nothing: ${source.value}`)
      return matches.map((rel) => ({
        name: rel.replace(/[\\/]/g, '__'),
        contents: `// ${rel}\n${readFileSync(join(cwd, rel), 'utf8')}`,
      }))
    }

    default:
      throw new Error(`unknown source kind '${source.kind}'`)
  }
}

/**
 * The spec is split on whitespace, so a pathspec works:
 *
 *   diff:main..HEAD
 *   diff:main..HEAD -- src/payments
 *
 * Narrowing to the part of a branch actually in question is usually the
 * difference between a reviewable subject and one too large to debate at all.
 */
function gitDiff(spec, cwd) {
  const parts = spec.split(/\s+/).filter(Boolean)
  const result = spawnSync('git', ['diff', '--no-color', ...parts], { cwd, encoding: 'utf8' })
  if (result.error) throw new Error(`git is required for a diff: subject: ${result.error.message}`)
  if (result.status !== 0)
    throw new Error(`git diff ${spec} failed:\n${result.stderr?.trim() || '(no output)'}`)
  if (!result.stdout.trim())
    throw new Error(`git diff ${spec} is empty — there is nothing to review.`)
  return result.stdout
}

export function currentBranch(cwd) {
  const result = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

export function writeSubject(files, dir) {
  for (const file of files) writeFileSync(join(dir, file.name), file.contents, 'utf8')
}

/** Candidate ids the models must score, handed to them verbatim in the prompt. */
export function candidatesFor(shape) {
  return shape === 'produce' ? ['author_proposal', 'critic_proposal'] : ['subject']
}
