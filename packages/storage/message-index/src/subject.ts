import { decodeWords } from './encoded-word.ts'

export interface BaseSubject {
  readonly subject: string
  /** Extraction removed a reply/forward marker (RFC 5256 §2.1, used by THREAD=ORDEREDSUBJECT). */
  readonly isReply: boolean
}

const BLOB = String.raw`\[[^\[\]]*\][ \t]*`
const LEADER = new RegExp(String.raw`^(?:(?:${BLOB})*(?:re|fwd?)[ \t]*(?:${BLOB})?:|[ \t])`, 'i')
const LEADING_BLOB = new RegExp(`^${BLOB}`)
const TRAILER = /(?:\(fwd\)|[ \t])$/i

/** RFC 5256 §2.1 base subject, before collation. */
export function baseSubject(raw: string): BaseSubject {
  // (1) decode, then tabs and line breaks to one space each run
  let s = decodeWords(raw)
    .replace(/\r?\n/g, '')
    .replace(/[ \t]+/g, ' ')
  let isReply = false
  for (;;) {
    // (2) trailers
    for (let m = TRAILER.exec(s); m; m = TRAILER.exec(s)) {
      if (m[0] !== ' ' && m[0] !== '\t') isReply = true
      s = s.slice(0, -m[0].length)
    }
    // (3)–(5) leaders and blobs until none match
    for (let changed = true; changed; ) {
      changed = false
      const leader = LEADER.exec(s)
      if (leader) {
        if (leader[0].trim()) isReply = true
        s = s.slice(leader[0].length)
        changed = true
      }
      // the whole run at once: a blob eats its trailing space, so no leader starts between two, and one pass per blob
      // rescans the rest of the run for a leader
      for (let blob = LEADING_BLOB.exec(s); blob && s.length > blob[0].length; blob = LEADING_BLOB.exec(s)) {
        s = s.slice(blob[0].length)
        changed = true
      }
    }
    // (6) [fwd: ... ]
    if (/^\[fwd:/i.test(s) && s.endsWith(']')) {
      s = s.slice(5, -1)
      isReply = true
      continue
    }
    return { subject: s, isReply }
  }
}
