import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { harness, type Harness } from '../jmap/support.ts'
import { JmapClient, JmapError } from '../../src/webmail/jmap/client.ts'
import type { Mailbox } from '../../src/webmail/jmap/types.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import {
  activateScript,
  deleteScript,
  FILTERS_SCRIPT,
  listScripts,
  mailboxPath,
  saveScript,
  scriptSource,
  supportsFilters,
  validateScript,
} from '../../src/webmail/state/filters.ts'

let h: Harness
let client: JmapClient

before(async () => {
  h = await harness()
  client = new JmapClient({
    sessionUrl: `${h.url}/jmap/session`,
    headers: () => ({ authorization: 'Bearer alice-token' }),
  })
  await client.connect()
})
after(() => h.close())

test('scripts round trip through JMAP Sieve: create, activate, read, update, validate, delete', async () => {
  assert.equal(supportsFilters(client), true)
  assert.deepEqual(await listScripts(client), [])
  const id = await saveScript(client, { name: FILTERS_SCRIPT, source: 'keep;', activate: true })
  let [s] = await listScripts(client)
  assert.equal(s?.id, id)
  assert.equal(s?.isActive, true)
  assert.equal(await scriptSource(client, s as NonNullable<typeof s>), 'keep;')
  assert.equal(await saveScript(client, { id, name: FILTERS_SCRIPT, source: 'discard;', activate: false }), id)
  ;[s] = await listScripts(client)
  assert.equal(await scriptSource(client, s as NonNullable<typeof s>), 'discard;')
  assert.equal(await validateScript(client, 'keep;'), null)
  assert.match((await validateScript(client, 'if {')) ?? '', /line 1/)
  await assert.rejects(
    saveScript(client, { name: 'bad', source: 'require "nope";', activate: false }),
    (e: unknown) => e instanceof JmapError && e.type === 'invalidSieve',
  )
  await assert.rejects(
    saveScript(client, { id, name: FILTERS_SCRIPT, source: 'if {', activate: false }),
    (e: unknown) => e instanceof JmapError && e.type === 'invalidSieve' && /line 1/.test(e.message),
  )
  await assert.rejects(deleteScript(client, id), (e: unknown) => e instanceof JmapError && e.type === 'sieveIsActive')
  await activateScript(client, null)
  assert.equal((await listScripts(client))[0]?.isActive, false)
  await activateScript(client, id)
  assert.equal((await listScripts(client))[0]?.isActive, true)
  await activateScript(client, null)
  await deleteScript(client, id)
  assert.deepEqual(await listScripts(client), [])
  const failure = await assert.rejects(deleteScript(client, 'missing'), (e: unknown) => e instanceof JmapError)
  assert.equal(failure, undefined)
})

test('a new script saved with activate gets the created id', async () => {
  const id = await saveScript(client, { name: 'other', source: 'keep;', activate: true })
  assert.equal((await listScripts(client)).find((s) => s.isActive)?.id, id)
})

test('the script limit is refused with the server’s text', async () => {
  const have = (await listScripts(client)).length
  for (let i = have; i < 64; i++) await saveScript(client, { name: `limit${i}`, source: 'keep;', activate: false })
  const refused = await saveScript(client, { name: 'limit-over', source: 'keep;', activate: false }).catch((e) => e)
  assert.equal(errorText(refused), 'at most 64 scripts')
  for (const s of await listScripts(client)) if (s.name?.startsWith('limit')) await deleteScript(client, s.id)
})

test('a script that files into the snoozed folder is refused by the server, by its name or its role', async () => {
  await h.call([['Mailbox/set', { accountId: 'acc-alice', create: { s: { name: 'Later', role: 'snoozed' } } }, 'm']])
  for (const folder of ['Later', 'Snoozed']) {
    const refused = await saveScript(client, {
      name: 'into-snoozed',
      source: `require "fileinto"; fileinto "${folder}";`,
      activate: false,
    }).catch((e) => e)
    assert.ok(refused instanceof JmapError && refused.type === 'invalidSieve', folder)
    assert.match(refused.message, /files mail into the Snoozed mailbox/)
  }
  assert.match((await validateScript(client, 'require "fileinto"; fileinto "Later";')) ?? '', /Snoozed mailbox/)
  assert.equal(await validateScript(client, 'require "fileinto"; fileinto "Work";'), null)
})

test('folder paths for fileinto', () => {
  const m = (id: string, name: string, parentId: string | null, role: string | null = null): Mailbox => ({
    id,
    name,
    parentId,
    role,
    sortOrder: 0,
    totalEmails: 0,
    unreadEmails: 0,
    totalThreads: 0,
    unreadThreads: 0,
  })
  const boxes = [
    m('i', 'Inbox', null, 'inbox'),
    m('a', 'Finance', null),
    m('b', 'Invoices', 'a'),
    m('c', 'Sub', 'i'),
    m('x', 'Loop', 'x'),
  ]
  assert.equal(mailboxPath(boxes, 'b'), 'Finance/Invoices')
  assert.equal(mailboxPath(boxes, 'c'), 'INBOX/Sub')
  assert.equal(mailboxPath(boxes, 'x'), 'Loop')
  assert.equal(mailboxPath(boxes, 'missing'), '')
})
