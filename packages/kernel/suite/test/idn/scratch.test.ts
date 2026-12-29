
import { it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { startBed, IDN } from './support/bed.ts'
import { SmtpClient } from './support/wire.ts'
import { mailOf } from './support/jmap.ts'
it('scratch', async () => {
  const bed = await startBed({ services: ['lists'] })
  try {
    const op = bed.operator
    await op.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
    const a = await op.directory.createPrincipal({ kind: 'individual', name: 'anna', emails: ['anna@'+IDN.a], password: 'pw-1234567-abc' })
    const b = await op.directory.createPrincipal({ kind: 'individual', name: 'ben', emails: ['ben@'+IDN.a], password: 'pw-1234567-abc' })
    const l = await op.directory.createPrincipal({ kind: 'list', name: 'team', emails: ['team@'+IDN.a], members: [a.id, b.id] })
    console.log(JSON.stringify(l))
    const c = await SmtpClient.connect(bed.port('mx'))
    await c.ehlo()
    console.log((await c.cmd('MAIL FROM:<anna@'+IDN.a+'>')).text)
    console.log((await c.cmd('RCPT TO:<team@'+IDN.a+'>')).text)
    console.log((await c.data('From: anna@'+IDN.a+'\nTo: team@'+IDN.a+'\nSubject: [x] hello list\nMessage-ID: <l1@x.example>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n')).text)
    c.close()
    await sleep(4000)
    console.log('anna', JSON.stringify((await mailOf(bed, { username: 'anna', password: 'pw-1234567-abc' })).map((x) => x.subject)))
    const m = await mailOf(bed, { username: 'ben', password: 'pw-1234567-abc' }, ['List-Id', 'List-Unsubscribe', 'List-Post', 'List-Archive', 'List-Help', 'List-Subscribe', 'Sender', 'Reply-To', 'Precedence'])
    console.log(JSON.stringify(m.map((x) => [x.subject, x.headers]), null, 1))
  } finally { await bed.close() }
})
