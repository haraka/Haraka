import { RawImap } from '../../../conformance/clients/imap-raw.ts'
import type { Snapshot, SnapshotMessage } from '../checker-mail.ts'
import { inspect } from '../message.ts'
import { USER } from './server.ts'

const number = (lines: string[], pattern: RegExp): number => Number(pattern.exec(lines.join('\n'))?.[1] ?? Number.NaN)

/**
 * Reads INBOX over IMAP: the SELECT counters and one entry per message. `bodies` fetches whole messages, to verify
 * each against its hash; without it only the Message-ID headers are fetched.
 */
export async function readMailbox(port: number, bodies: boolean): Promise<Snapshot> {
  const imap = new RawImap(port)
  try {
    await imap.greeting
    const login = await imap.run(`LOGIN ${USER.login} ${USER.password}`)
    if (!login.at(-1)?.includes(' OK ')) throw new Error(`LOGIN: ${login.at(-1)}`)
    const select = await imap.run('SELECT INBOX')
    if (!select.at(-1)?.includes(' OK ')) throw new Error(`SELECT: ${select.at(-1)}`)
    const snapshot = {
      uidValidity: number(select, /UIDVALIDITY (\d+)/),
      uidNext: number(select, /UIDNEXT (\d+)/),
      highestModseq: number(select, /HIGHESTMODSEQ (\d+)/),
    }
    const exists = number(select, /\* (\d+) EXISTS/)
    const messages: SnapshotMessage[] = []
    if (exists > 0) {
      const what = bodies ? 'BODY.PEEK[]' : 'BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]'
      const fetch = await imap.run(`FETCH 1:* (UID ${what})`)
      if (!fetch.at(-1)?.includes(' OK ')) throw new Error(`FETCH: ${fetch.at(-1)}`)
      for (const line of fetch) {
        const literal = /^(\* \d+ FETCH \([^{]*)\{(\d+)\}\r\n/.exec(line)
        if (!literal) continue
        const size = Number(literal[2])
        const start = literal[0].length
        const uid = /UID (\d+)/.exec(`${literal[1]}${line.slice(start + size)}`)?.[1]
        if (uid === undefined) continue
        const seen = inspect(line.slice(start, start + size))
        messages.push({ uid: Number(uid), id: seen.id, intact: bodies ? seen.intact : null })
      }
    }
    await imap.run('LOGOUT').catch(() => undefined)
    return { ...snapshot, messages }
  } finally {
    imap.close()
  }
}
