import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Writes queue files exactly as Haraka v3 does: the name from outbound/qfile.js `name()`, the content from
 * outbound/index.js `build_todo` (4-byte big-endian length, `\n` + tab-indented JSON todo + `\n`, then the message).
 * `node make-v3-queue.ts [<haraka-v3-checkout>]` regenerates v3-queue/ with v3's own qfile.js when the checkout exists.
 */

export interface V3Todo {
  queue_time: number
  domain: string
  rcpt_to: unknown[]
  mail_from: unknown
  notes: Record<string, unknown>
  uuid: string
  force_tls?: boolean
}

interface QfileModule {
  name(o: {
    arrival?: number
    next_attempt?: number
    attempts?: number
    pid?: number
    uid?: string
    host?: string
  }): string
}

/** v3's qfile.js when a checkout is at hand; else the same format, re-implemented. */
export function loadQfile(
  checkout = process.env.HARAKA_V3 ?? path.resolve(import.meta.dirname, '../../../../../../../Haraka'),
): QfileModule {
  try {
    return createRequire(import.meta.url)(path.join(checkout, 'outbound', 'qfile.js')) as QfileModule
  } catch {
    let counter = 0
    return {
      name: (o) =>
        [
          o.arrival ?? Date.now(),
          o.next_attempt ?? Date.now(),
          o.attempts ?? 0,
          o.pid ?? process.pid,
          o.uid ?? 'AbC123',
          ++counter,
          (o.host ?? 'mx.example').replace(/\\/g, '\\057').replace(/:/g, '\\072').replace(/_/g, '\\137'),
        ].join('_'),
    }
  }
}

/** An address as `@haraka/email-address` serialises through JSON.stringify. */
export const v3Address = (user: string | null, host: string | null) => ({
  original: user === null ? '<>' : `<${user}@${host}>`,
  original_host: host,
  host,
  user,
})

export function buildTodo(todo: V3Todo): Buffer {
  const todoStr = `\n${JSON.stringify(todo, null, '\t')}\n`
  const len = Buffer.byteLength(todoStr)
  const buf = Buffer.alloc(4 + len)
  buf.writeUInt32BE(len, 0)
  buf.write(todoStr, 4)
  return buf
}

export async function writeV3File(dir: string, name: string, todo: V3Todo, message: string): Promise<string> {
  await fs.writeFile(path.join(dir, name), Buffer.concat([buildTodo(todo), Buffer.from(message)]))
  return name
}

export const SAMPLE_MESSAGE =
  'Received: (Haraka outbound); Mon, 02 Mar 2026 10:00:00 +0000\r\nFrom: <alice@example.org>\r\nSubject: v3 queued\r\n\r\nbody line\r\n'

/** The fixture set: a fresh item, a deferred one with two recipients, a null sender, one with force_tls. */
export async function makeV3Queue(dir: string, qfile = loadQfile()): Promise<string[]> {
  await fs.mkdir(dir, { recursive: true })
  const t = 1772445600000
  const base = {
    notes: { spf_mail_result: 'Pass', queue: { wants: 'outbound' } },
    mail_from: v3Address('alice', 'example.org'),
  }
  return [
    await writeV3File(
      dir,
      qfile.name({ arrival: t, next_attempt: t, attempts: 0, pid: 4242, uid: 'Fresh1', host: 'mx_1.example' }),
      {
        ...base,
        queue_time: t,
        domain: 'example.com',
        rcpt_to: [v3Address('bob', 'example.com')],
        uuid: 'A1B2C3D4-0000-4000-8000-000000000001.1',
      },
      SAMPLE_MESSAGE,
    ),
    await writeV3File(
      dir,
      qfile.name({
        arrival: t,
        next_attempt: 4102444800000,
        attempts: 2,
        pid: 4242,
        uid: 'Defer2',
        host: 'mx_1.example',
      }),
      {
        ...base,
        queue_time: t,
        domain: 'Example.NET',
        rcpt_to: [v3Address('carol', 'example.net'), v3Address('dave', 'example.net')],
        uuid: 'A1B2C3D4-0000-4000-8000-000000000002.1',
      },
      SAMPLE_MESSAGE,
    ),
    await writeV3File(
      dir,
      qfile.name({ arrival: t, next_attempt: t, attempts: 0, pid: 4242, uid: 'Bounce', host: 'mx_1.example' }),
      {
        ...base,
        queue_time: t,
        domain: 'example.org',
        rcpt_to: ['<alice@example.org>'],
        mail_from: v3Address(null, null),
        uuid: 'A1B2C3D4-0000-4000-8000-000000000003.1',
      },
      SAMPLE_MESSAGE,
    ),
    await writeV3File(
      dir,
      qfile.name({ arrival: t, next_attempt: t, attempts: 0, pid: 4242, uid: 'ForceT', host: 'mx_1.example' }),
      {
        ...base,
        queue_time: t,
        domain: 'tls.example',
        rcpt_to: [v3Address('erin', 'tls.example')],
        uuid: 'A1B2C3D4-0000-4000-8000-000000000004.1',
        force_tls: true,
      },
      SAMPLE_MESSAGE,
    ),
  ]
}

if (import.meta.main) {
  const out = path.join(import.meta.dirname, 'v3-queue')
  await fs.rm(out, { recursive: true, force: true })
  const files = await makeV3Queue(out, loadQfile(process.argv[2]))
  process.stdout.write(`${files.join('\n')}\n`)
}
