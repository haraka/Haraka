import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type DirectoryBackend, directoryServiceRef } from '@haraka/auth'
import type { AccountId, PrincipalId } from '@haraka/core'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { type Started, start } from './support.ts'

const memory = memoryDirectory({
  principals: [{ name: 'alice', emails: ['alice@local.test'], account: 'acct-alice' as AccountId }],
})
const directory: DirectoryBackend = {
  ...memory,
  // DAV opens accounts through the sharing service, which finds an account's owner here (as SQL and LDAP do)
  principalByAccount: async (account) => (account === 'acct-alice' ? memory.principal('alice' as PrincipalId) : null),
  verifyPassword: async (_id, password) =>
    ({ ok: password === 'secret' }) as Awaited<ReturnType<DirectoryBackend['verifyPassword']>>,
}

const VCARD = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c1\r\nFN:Carol Dav\r\nEMAIL:carol@x.test\r\nEND:VCARD\r\n'
const AUTH = { authorization: `Basic ${Buffer.from('alice@local.test:secret').toString('base64')}` }
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts', 'urn:ietf:params:jmap:calendars']

describe('jmap composition: JMAP Contacts over the groupware store the dav service writes', () => {
  let s: Started
  before(async () => {
    s = await start(
      {
        services: ['store', '@haraka/dav', '@haraka/jmap'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        dav: { main: { allow_insecure: true } },
        jmap: { main: { allow_insecure: true } },
      },
      { services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => s?.stop())

  const jmap = async (methodCalls: unknown[]) => {
    const res = await fetch(`http://127.0.0.1:${s.http}/jmap/api`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ using: USING, methodCalls }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses
  }

  it('advertises contacts, and JMAP reads a card CardDAV wrote', async () => {
    const session = (await (await fetch(`http://127.0.0.1:${s.http}/jmap/session`, { headers: AUTH })).json()) as {
      capabilities: Record<string, unknown>
    }
    assert.ok(session.capabilities['urn:ietf:params:jmap:contacts'])
    const put = await fetch(`http://127.0.0.1:${s.http}/dav/addressbooks/acct-alice/default/c1.vcf`, {
      method: 'PUT',
      headers: { ...AUTH, 'content-type': 'text/vcard' },
      body: VCARD,
    })
    assert.equal(put.status, 201)
    const responses = await jmap([['ContactCard/get', { accountId: 'acct-alice' }, 'g']])
    const list = ((responses[0] as [string, unknown, string])[1] as { list: { uid: string; name: { full: string } }[] })
      .list
    assert.deepEqual(
      list.map((c) => [c.uid, c.name.full]),
      [['c1', 'Carol Dav']],
    )
  })

  it('offers JMAP Calendars on the same store (jmap.ini [calendars] enabled by default)', async () => {
    const [cal] = await jmap([['Calendar/get', { accountId: 'acct-alice' }, 'c']])
    const calendars = (cal as [string, { list: { id: string; isDefault: boolean }[] }, string])[1].list
    const def = calendars.find((c) => c.isDefault)
    assert.ok(def)
    const [set] = await jmap([
      [
        'CalendarEvent/set',
        {
          accountId: 'acct-alice',
          create: {
            e: {
              calendarIds: { [def.id]: true },
              title: 'Composed',
              start: '2026-12-01T10:00:00',
              timeZone: 'Europe/London',
            },
          },
        },
        'e',
      ],
    ])
    const created = (set as [string, { created: Record<string, { id: string }> }, string])[1].created
    assert.match(created.e?.id ?? '', /^O/)
  })
})
