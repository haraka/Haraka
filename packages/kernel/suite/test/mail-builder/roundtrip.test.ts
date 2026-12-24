import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness } from '../../../haraka/test/outbound/support/harness.ts'
import { buildMail } from '../../src/mail-builder.ts'
import { mimeTree, parse } from './support.ts'

const sinks: Sink[] = []
after(() => Promise.all(sinks.map((s) => s.close())))
const zone = {
  'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
  'mx.example.test': { A: ['127.0.0.1'] },
}

const TEXT = [
  'Bonjour Élodie,',
  '',
  'Votre rendez-vous de l’équipe est confirmé pour le 5 janvier à 14 h 30.',
  '.',
  '.une ligne qui commence par un point',
  '..deux points',
  `${'très long '.repeat(130)}`,
  'À bientôt !',
  '',
].join('\n')

const mail = () =>
  buildMail({
    from: { name: 'Équipe Haraka', email: 'a@src.test' },
    to: { name: 'Élodie', email: 'b@example.test' },
    subject: 'Confirmation de votre rendez-vous avec l’équipe : le 5 janvier à 14 h 30, salle des événements',
    text: TEXT,
    language: 'fr-CA',
    auto: 'auto-generated',
  })

describe('a built French mail through the outbound SMTP client', () => {
  for (const eightBitMime of [true, false]) {
    it(`arrives byte for byte with 8BITMIME ${eightBitMime ? 'offered' : 'not offered'}`, async () => {
      const sink = await startSink({ eightBitMime })
      sinks.push(sink)
      const h = harness({ zone, ports: { '*': sink.port } })
      const sent = mail()
      await enqueue(h.store, { to: ['b@example.test'], body: sent.toString('latin1') })
      h.runner.start()
      await waitFor(() => h.store.size === 0 && sink.messages.length === 1, 'delivered')
      await h.close()
      const [arrived] = sink.messages
      assert.ok(arrived)
      assert.equal(arrived.mailParams.BODY, undefined)
      assert.ok(
        arrived.body.every((b) => b < 0x80),
        'no 8-bit byte on the wire',
      )
      assert.equal(arrived.body.toString('latin1'), sent.toString('latin1'))
      const tree = await mimeTree(arrived.body)
      assert.equal((await tree.decoded(tree.root)).toString(), TEXT.replace(/\n/g, '\r\n'))
      assert.equal(parse(arrived.body).header('Content-Language'), 'fr-CA')
    })
  }
})
