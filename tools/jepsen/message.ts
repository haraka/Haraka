import { createHash } from 'node:crypto'
import type { Rng } from './rng.ts'

const ID_DOMAIN = 'jepsen.test'
const sum = (body: string) => createHash('sha256').update(body, 'latin1').digest('hex')

/** A message whose Message-ID names it and whose header carries the hash of its body, so a reader finds both loss and damage. */
export function buildMessage(id: string, to: string, bodyBytes: number, rng: Rng): string {
  const lines = rng
    .bytes(Math.ceil((bodyBytes * 3) / 4))
    .toString('base64')
    .match(/.{1,76}/g)
  const body = `${(lines ?? []).join('\r\n')}\r\n`
  return [
    'From: jepsen@sender.test',
    `To: ${to}`,
    `Subject: jepsen ${id}`,
    `Message-ID: <${id}@${ID_DOMAIN}>`,
    'Date: Fri, 01 Jan 2027 00:00:00 +0000',
    `X-Jepsen-Sum: ${sum(body)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=us-ascii',
    '',
    body,
  ].join('\r\n')
}

export interface Seen {
  /** The id in the Message-ID; null for mail this run did not send. */
  readonly id: string | null
  /** Whether the body still hashes to the sum in the header; null when only headers were read. */
  readonly intact: boolean | null
}

export function inspect(raw: string): Seen {
  const split = raw.indexOf('\r\n\r\n')
  const head = split < 0 ? raw : raw.slice(0, split)
  const id = new RegExp(`^Message-ID:\\s*<([^@>]+)@${ID_DOMAIN.replace('.', '\\.')}>`, 'im').exec(head)?.[1] ?? null
  const claimed = /^X-Jepsen-Sum:\s*([0-9a-f]{64})\s*$/im.exec(head)?.[1]
  if (split < 0 || claimed === undefined) return { id, intact: null }
  return { id, intact: sum(raw.slice(split + 4)) === claimed }
}
