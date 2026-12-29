
import { it } from 'node:test'
import { startBed, IDN } from './support/bed.ts'
import { SmtpClient } from './support/wire.ts'
it('scratch', async () => {
  const bed = await startBed()
  try {
    const op = bed.operator
    await op.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
    await op.directory.createPrincipal({ kind: 'individual', name: 'ben', emails: ['ben@'+IDN.a], password: 'pw-1234567-abc' })
    bed.zone.publish(IDN.a, 'TXT', 'v=spf1 ip4:93.184.216.34 -all')
    const t0 = Date.now(); const lap = (l: string) => console.log(l, Date.now() - t0)
    const c = await SmtpClient.injected(bed.server, 'mx', '93.184.216.34'); lap('greet')
    await c.ehlo(); lap('ehlo')
    console.log((await c.cmd('MAIL FROM:<x@'+IDN.a+'>')).text); lap('mail')
    await c.cmd('RCPT TO:<ben@'+IDN.a+'>'); lap('rcpt')
    console.log((await c.data('From: x@'+IDN.a+'\nTo: ben\nSubject: t\n\nb\n')).text); lap('data')
    console.log([...new Set(bed.zone.asked.map((q) => q.type + ' ' + q.name))].join('\n'))
  } finally { await bed.close() }
})
