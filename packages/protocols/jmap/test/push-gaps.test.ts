import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { SharingService } from 'haraka-suite/store'
import { ALICE, type Harness, harness, type Json, message, USING } from './support.ts'

const A = ALICE.accountId

/** The `changed` of each StateChange an EventSource channel sends. */
function stateChanges(res: Response) {
  const got: Json[] = []
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  let buf = ''
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buf += new TextDecoder().decode(value)
      for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
        const block = buf.slice(0, at)
        buf = buf.slice(at + 2)
        const data = /^event: state\ndata: (.*)$/m.exec(block)?.[1]
        if (data) got.push(JSON.parse(data).changed)
      }
    }
  })()
  return { got, cancel: () => reader.cancel() }
}

/**
 * A push channel must not miss a change committed while it reads the states it starts from. The user's share events
 * are the last thing a channel reads before it watches the store: the test's change runs right after that read.
 */
describe('JMAP push: a change while a channel starts', () => {
  // a harness each: an earlier channel's watch or cached states would hide the gap
  let h: Harness
  beforeEach(async () => {
    h = await harness()
  })
  afterEach(() => h.close())

  const afterStatesRead = (change: () => Promise<unknown>) => {
    const sharing = h.sharing as { shareEvents: SharingService['shareEvents'] }
    const read = sharing.shareEvents
    sharing.shareEvents = async (...args) => {
      const out = await read.apply(h.sharing, args)
      sharing.shareEvents = read
      await change()
      return out
    }
  }

  it('pushes an email delivered meanwhile', async () => {
    afterStatesRead(() => h.deliver(message({ subject: 'meanwhile' })))
    const ev = stateChanges(await h.fetch('/jmap/eventsource?types=Email&closeafter=no&ping=0'))
    const changed = await waitFor(() => ev.got.find((c) => c[A]?.Email), 'an Email StateChange')
    assert.ok(changed[A].Email)
    await ev.cancel()
  })

  it('pushes an address book created meanwhile', async () => {
    const using = [...USING, 'urn:ietf:params:jmap:contacts']
    afterStatesRead(() =>
      h.call([['AddressBook/set', { accountId: A, create: { b: { name: 'Meanwhile' } } }, 'a']], { using }),
    )
    const ev = stateChanges(await h.fetch('/jmap/eventsource?types=AddressBook&closeafter=no&ping=0'))
    const changed = await waitFor(() => ev.got.find((c) => c[A]?.AddressBook), 'an AddressBook StateChange')
    assert.ok(changed[A].AddressBook)
    await ev.cancel()
  })
})
