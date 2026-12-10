/** One TAP test point; `children` holds its subtest's points (Test::More indents a subtest by 4 spaces). */
export interface TapPoint {
  readonly ok: boolean
  readonly name: string
  readonly directive?: 'skip' | 'todo'
  readonly reason?: string
  readonly children: readonly TapPoint[]
  readonly diag: string[]
}

export interface TapDocument {
  readonly plan: { readonly count: number; readonly skip?: string } | null
  readonly points: readonly TapPoint[]
  /** Comment lines at the top level that follow no test point. */
  readonly diag: readonly string[]
  readonly bailOut?: string
}

const POINT = /^(not )?ok\b(?:\s+\d+)?(?:\s*-)?\s*(.*?)(?:\s+#\s*(SKIP|TODO)\b\s*(.*))?$/i
const PLAN = /^1\.\.(\d+)(?:\s*#\s*SKIP\S*\s*(.*))?/i

export function parseTap(text: string): TapDocument {
  let plan: TapDocument['plan'] = null
  let bailOut: string | undefined
  const diag: string[] = []
  // points read so far at each depth, waiting for their parent's line
  const pending: TapPoint[][] = [[]]
  // comments inside a subtest before its first point; they belong to the subtest's own point
  const orphans: string[][] = []
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  const depthOf = (raw = '') => Math.floor((raw.match(/^ */) as RegExpMatchArray)[0].length / 4)
  for (const [i, raw] of lines.entries()) {
    const depth = depthOf(raw)
    const line = raw.slice(depth * 4).trimEnd()
    pending[depth] ??= []
    const level = pending[depth]
    const point = POINT.exec(line)
    if (point) {
      const children = pending[depth + 1] ?? []
      const early = orphans[depth + 1] ?? []
      pending.length = depth + 1
      orphans.length = depth + 1
      const directive = point[3]?.toLowerCase() as 'skip' | 'todo' | undefined
      level.push({
        ok: !point[1],
        name: point[2] as string,
        ...(directive ? { directive, reason: point[4] as string } : {}),
        children,
        diag: early,
      })
      continue
    }
    if (line.startsWith('#')) {
      // a subtest's name line: `# Subtest: x` (or `# x` from older Test::More) just above its deeper points
      if (depthOf(lines[i + 1]) > depth) continue
      const comment = line.replace(/^#\s?/, '')
      const last = level.at(-1)
      if (last) last.diag.push(comment)
      else if (depth === 0) diag.push(comment)
      else {
        orphans[depth] ??= []
        orphans[depth].push(comment)
      }
      continue
    }
    const planned = depth === 0 ? PLAN.exec(line) : null
    if (planned) plan = { count: Number(planned[1]), ...(planned[2] !== undefined ? { skip: planned[2] } : {}) }
    else if (depth === 0 && line.startsWith('Bail out!')) bailOut = line.slice(9).trim()
  }
  return { plan, points: pending[0] as TapPoint[], diag, ...(bailOut !== undefined ? { bailOut } : {}) }
}

const failed = (p: TapPoint) => !p.ok && p.directive !== 'todo'

/** The innermost failed points, as `outer > inner` name paths, each with its diagnostics. */
export function failures(points: readonly TapPoint[], prefix = ''): { name: string; diag: string[] }[] {
  const out: { name: string; diag: string[] }[] = []
  for (const p of points) {
    if (!failed(p)) continue
    const name = prefix ? `${prefix} > ${p.name}` : p.name
    const inner = failures(p.children, name)
    if (inner.length) out.push(...inner)
    else out.push({ name, diag: p.diag })
  }
  return out
}

export type FileStatus = 'pass' | 'fail' | 'skip'

export interface FileResult {
  readonly status: FileStatus
  readonly exit: number
  readonly tests: number
  readonly failed: number
  readonly skipReason?: string
  readonly failures: readonly string[]
  /** Diagnostics of the failures, and of the file when it died; capped. */
  readonly diag?: string
}

const DIAG_LIMIT = 4000

/** A test file's verdict from its TAP and exit code: it fails on any failed point, a short plan or a bad exit. */
export function fileResult(tap: string, exit: number): FileResult {
  const doc = parseTap(tap)
  if (doc.plan?.skip !== undefined && doc.plan.count === 0)
    return { status: 'skip', exit, tests: 0, failed: 0, skipReason: doc.plan.skip, failures: [] }
  const bad = failures(doc.points)
  const problems = bad.map((f) => f.name)
  if (doc.bailOut !== undefined) problems.push(`bail out: ${doc.bailOut}`)
  if (!doc.plan) problems.push('no plan: the file died')
  else if (doc.plan.count !== doc.points.length)
    problems.push(`planned ${doc.plan.count} tests, ran ${doc.points.length}`)
  if (exit !== 0 && !problems.length) problems.push(`exit ${exit}`)
  const tail = problems.length > bad.length ? ['output ends:', ...tap.trimEnd().split('\n').slice(-20)] : []
  const diag = [...bad.flatMap((f) => [`${f.name}:`, ...f.diag]), ...tail].join('\n').slice(0, DIAG_LIMIT)
  return {
    status: problems.length ? 'fail' : 'pass',
    exit,
    tests: doc.points.length,
    failed: bad.length,
    failures: problems,
    ...(diag ? { diag } : {}),
  }
}
