import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId } from 'haraka/core'
import { type SpecialUse, uidRange, uidSet } from 'haraka-suite/store'
import { buildFixtureIndex } from './fixture-index.ts'
import { collect, input, message, ORIGIN, readAll, type StoreHarness, service } from './kit.ts'

export interface DatasetMessage {
  readonly uid: number
  readonly flags: readonly string[]
  readonly internalDate: number
  readonly text: string
}

/** What every schema fixture holds, written with that version's frozen DDL. */
export const UPGRADE_DATASET = {
  account: 'upgrade' as AccountId,
  modseq: 10n,
  uidValidity: 1_700_000_001,
  subscriptions: ['INBOX', 'Archive'],
  mailboxes: [
    {
      id: '1' as MailboxId,
      name: 'INBOX',
      specialUse: [] as SpecialUse[],
      uidValidity: 1_700_000_000,
      uidNext: 4,
      messages: [
        { uid: 1, flags: ['\\Seen'], internalDate: Date.UTC(2025, 0, 1), text: message('u1') },
        { uid: 3, flags: ['$Later'], internalDate: Date.UTC(2025, 0, 2), text: message('u3') },
      ] as DatasetMessage[],
    },
    {
      id: '2' as MailboxId,
      name: 'Archive',
      specialUse: ['\\Archive'] as SpecialUse[],
      uidValidity: 1_700_000_001,
      uidNext: 2,
      messages: [{ uid: 1, flags: [], internalDate: Date.UTC(2025, 0, 3), text: message('u4') }] as DatasetMessage[],
    },
  ],
}

/** Upgrade from every earlier schema version (07 §4.4): migrate, then the data reads back and keeps working. */
export function upgradeTests(h: StoreHarness): void {
  describe(`${h.name}: schema upgrades`, () => {
    for (const fixture of h.fixtures ?? []) {
      it(`upgrades a version ${fixture.version} store`, async () => {
        const inst = await fixture.create()
        try {
          assert.deepEqual(await inst.driver.migrate(), { from: fixture.version, to: h.schemaVersion })
          assert.deepEqual(await inst.driver.migrate(), { from: h.schemaVersion, to: h.schemaVersion })
          const svc = service(inst)
          const store = await svc.open(UPGRADE_DATASET.account)
          const boxes = await store.mailboxes()
          for (const want of UPGRADE_DATASET.mailboxes) {
            const mb = boxes.find((m) => m.name === want.name)
            assert.ok(mb, want.name)
            assert.equal(mb.uidValidity, want.uidValidity)
            assert.deepEqual(mb.specialUse, want.specialUse)
            assert.equal(mb.subscribed, UPGRADE_DATASET.subscriptions.includes(want.name))
            const s = await store.status(mb.id)
            assert.equal(s.uidNext, want.uidNext)
            const metas = await collect(store.fetchMeta(mb.id, uidRange(1, 100), ['flags', 'internalDate', 'blob'], {}))
            assert.deepEqual(
              metas.map((m) => [m.uid, m.flags, m.internalDate]),
              want.messages.map((m) => [m.uid, m.flags, m.internalDate]),
            )
            for (const [i, m] of metas.entries())
              assert.equal((await readAll(await inst.blobs.get(m.blob as never))).toString(), want.messages[i]?.text)
            const indexes = await collect(store.fetchMeta(mb.id, uidRange(1, 100), ['index'], {}))
            assert.deepEqual(
              indexes.map((m) => m.index),
              metas.map((m, i) => {
                const w = want.messages[i] as DatasetMessage
                return buildFixtureIndex(Buffer.from(w.text), m.blob as BlobId, w.internalDate)
              }),
            )
            for (const m of want.messages) {
              const n = m.text.match(/^Subject: message (\S+)/m)?.[1] as string
              const one = uidSet([m.uid])
              assert.deepEqual(
                await store.search(mb.id, { key: 'text', field: 'subject', value: n.toUpperCase() }),
                one,
              )
              assert.deepEqual(await store.search(mb.id, { key: 'text', field: 'body', value: `body ${n}` }), one)
              assert.deepEqual(await store.search(mb.id, { key: 'header', name: 'message-id', value: `<m${n}@` }), one)
            }
          }
          const inbox = (boxes.find((m) => m.name === 'INBOX') as { id: MailboxId }).id
          const r = await store.append(inbox, [await input(store, message('new'))], ORIGIN)
          assert.deepEqual(r.uids, [4])
          assert.ok(r.modseq > UPGRADE_DATASET.modseq)
          const mb = await store.createMailbox('Fresh', {}, ORIGIN)
          assert.ok(mb.uidValidity > UPGRADE_DATASET.uidValidity)
          assert.deepEqual(await svc.verify(UPGRADE_DATASET.account), { ok: true, problems: [] })
          await store.close()
        } finally {
          await inst.destroy()
        }
      })
    }
  })
}
