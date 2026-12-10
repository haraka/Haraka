import path from 'node:path'

export interface Counts {
  found: number
  hit: number
}

export interface FileCoverage {
  file: string
  lines: Counts
  branches: Counts
  functions: Counts
}

const zero = (): Counts => ({ found: 0, hit: 0 })

/** reads the per-file LF/LH, BRF/BRH and FNF/FNH totals; paths become relative to cwd */
export function parseLcov(text: string, cwd = process.cwd()): FileCoverage[] {
  const out: FileCoverage[] = []
  let current: FileCoverage | undefined
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    const key = colon < 0 ? line : line.slice(0, colon)
    const value = line.slice(colon + 1)
    if (key === 'SF') {
      current = {
        file: path.relative(cwd, path.resolve(cwd, value)),
        lines: zero(),
        branches: zero(),
        functions: zero(),
      }
      continue
    }
    if (!current) continue
    if (key === 'end_of_record') {
      out.push(current)
      current = undefined
      continue
    }
    const n = Number(value)
    if (key === 'LF') current.lines.found = n
    else if (key === 'LH') current.lines.hit = n
    else if (key === 'BRF') current.branches.found = n
    else if (key === 'BRH') current.branches.hit = n
    else if (key === 'FNF') current.functions.found = n
    else if (key === 'FNH') current.functions.hit = n
  }
  return out
}

export const percent = (c: Counts): number => (c.found === 0 ? 100 : (100 * c.hit) / c.found)
