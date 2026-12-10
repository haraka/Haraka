/** human-readable text, server-chosen numbers and server-specific keywords are replaced by placeholders */
export function normalise(lines: string[], uidvalidity: Map<string, string>): string[] {
  return lines
    .map((l) => l.replace(/^T\d+ /, 'TAG '))
    .map((l) =>
      l.replace(/^(TAG|\*) (OK|NO|BAD|BYE|PREAUTH)( \[[^\]]*\])?.*$/, (_m, t, s, code) => `${t} ${s}${code ?? ''}`),
    )
    .map((l) => l.replace(/\[CAPABILITY [^\]]*\]/, '[CAPABILITY]'))
    .map((l) =>
      l.replace(/(UIDVALIDITY |COPYUID |APPENDUID )(\d+)/g, (_m, k, v) => {
        if (!uidvalidity.has(v)) uidvalidity.set(v, `V${uidvalidity.size + 1}`)
        return `${k}${uidvalidity.get(v)}`
      }),
    )
    .map((l) => l.replace(/(UIDVALIDITY )V\d+/g, '$1V').replace(/(COPYUID )V\d+/g, '$1V'))
    .map((l) => l.replace(/(HIGHESTMODSEQ |MODSEQ \(|MODSEQ )\d+/g, '$1M').replace(/\(MODSEQ M\)$/, '(MODSEQ M)'))
    .map((l) => l.replace(/INTERNALDATE "[^"]*"/g, 'INTERNALDATE "D"'))
    .map((l) => l.replace(/ ?\$HasNoAttachment| ?\$HasAttachment/g, '').replace(/\( /g, '('))
}

export const sortList = (inner: string) => inner.split(' ').filter(Boolean).sort().join(' ')

export const expandSet = (set: string) =>
  set
    .split(',')
    .flatMap((part) => {
      const [a, b] = part.split(':').map(Number) as [number, number | undefined]
      return b === undefined ? [a] : Array.from({ length: b - a + 1 }, (_, i) => a + i)
    })
    .join(',')

/**
 * Differences the RFCs leave to the server: order of flags, LIST entries and STATUS items, quoting of names,
 * sequence-set compression, the case of echoed section names and of BODYSTRUCTURE strings, the default
 * charset parameter and trailing NIL extension fields. Applied on top of normalise() for the second report.
 */
export function canonical(lines: string[]): string[] {
  const out = lines
    .map((l) => l.replace(/(FLAGS|PERMANENTFLAGS) \(([^)]*)\)/g, (_m, k, inner) => `${k} (${sortList(inner)})`))
    .map((l) => l.replace(/^(\* (?:LIST|LSUB) \(([^)]*)\) "\/" )"([^"]*)"$/, '$1$3'))
    .map((l) => l.replace(/^(\* (?:LIST|LSUB) )\(([^)]*)\)/, (_m, k, inner) => `${k}(${sortList(inner)})`))
    .map((l) =>
      l.replace(/^(\* STATUS \S+ )\((.*)\)$/, (_m, k, inner) => {
        const parts = inner.split(' ')
        const pairs: string[] = []
        for (let i = 0; i < parts.length; i += 2) pairs.push(`${parts[i]} ${parts[i + 1]}`)
        return `${k}(${pairs.sort().join(' ')})`
      }),
    )
    .map((l) => l.replace(/COPYUID V (\S+) (\S+)\]/, (_m, a, b) => `COPYUID V ${expandSet(a)} ${expandSet(b)}]`))
    .map((l) =>
      l.replace(/BODY\[([A-Z.]+) \(([^)]*)\)\]/gi, (_m, s, f) => `BODY[${s.toUpperCase()} (${f.toUpperCase()})]`),
    )
    .map((l) => {
      if (!/BODY(STRUCTURE)? \(/.test(l) || /BODY\[/.test(l)) return l
      return l
        .replace(/"[^"]*"/g, (s) => s.toUpperCase())
        .replace(/\("CHARSET" "US-ASCII"\)/g, 'NIL')
        .replace(/( NIL)+\)/g, ')')
    })
  const isList = (l: string) => /^\* (LIST|LSUB) /.test(l)
  return [...out.filter(isList).sort(), ...out.filter((l) => !isList(l))]
}
