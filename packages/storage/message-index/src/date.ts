import { stripComments } from './params.ts'

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
/** RFC 5322 §4.3 obs-zone; military zones other than Z are unreliable and count as +0000. */
const ZONES: Record<string, number> = {
  ut: 0,
  gmt: 0,
  z: 0,
  edt: -4,
  est: -5,
  cdt: -5,
  cst: -6,
  mdt: -6,
  mst: -7,
  pdt: -7,
  pst: -8,
}

// whitespace runs become one space before matching: adjacent optional `\s*` would backtrack polynomially on long runs
const DATE =
  /^ ?(?:[a-z]+ ?,? ?)?(\d{1,2}) ?[- ]? ?([a-z]{3})[a-z]* ?[- ]? ?(\d{2,4}) (\d{1,2}) ?: ?(\d{2})(?: ?: ?(\d{2}))? ?(?:([+-])(\d{2})(\d{2})|([a-z]+))?/i

const match = (text: string) => DATE.exec(stripComments(text).replace(/\s+/g, ' '))

/** Minutes east of UTC; null without a zone or with an unknown name. */
function zoneOf(m: RegExpExecArray): number | null {
  if (m[7]) return (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]))
  const hours = m[10] === undefined ? undefined : ZONES[m[10].toLowerCase()]
  return hours === undefined ? null : hours * 60
}

/** Parses an RFC 5322 date-time (with obsolete forms); ms since the epoch, or null when it cannot be read. */
export function parseDate(text: string): number | null {
  const m = match(text)
  if (!m) return null
  const month = MONTHS.indexOf((m[2] as string).toLowerCase())
  if (month < 0) return null
  let year = Number(m[3])
  // RFC 5322 §4.3: two digits are 19xx from 50, 20xx below; three digits add 1900
  if ((m[3] as string).length === 2) year += year < 50 ? 2000 : 1900
  else if ((m[3] as string).length === 3) year += 1900
  const offset = zoneOf(m) ?? 0
  const [day, hour, minute, second] = [Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)]
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null
  return Date.UTC(year, month, day, hour, minute, second) - offset * 60_000
}

/** The zone an RFC 5322 date was written in, in minutes east of UTC (`-0800`, `EST`); null when it names none. */
export function dateZone(text: string): number | null {
  const m = match(text)
  return m ? zoneOf(m) : null
}
