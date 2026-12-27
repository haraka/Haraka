/** A record and the line of the file it starts on (a quoted field may run over several). */
export interface CsvRow {
  readonly line: number
  readonly fields: string[]
}

/** RFC 4180 CSV: one record per line, `"` quotes a field, `""` is a quote inside it. Blank records are dropped. */
export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let line = 1
  let start = 1
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (quoted) {
      if (c !== '"') {
        field += c
        if (c === '\n' || (c === '\r' && text[i + 1] !== '\n')) line++
      } else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push({ line: start, fields: row })
      row = []
      field = ''
      start = ++line
    } else field += c
  }
  if (field !== '' || row.length > 0) rows.push({ line: start, fields: [...row, field] })
  return rows.filter((r) => r.fields.some((f) => f.trim() !== ''))
}

/**
 * One CSV field. A field a spreadsheet would run as a formula (`=`, `+`, `-`, `@` first) gets a leading `'`: the
 * targets and sources come from senders and reporters.
 */
export function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
