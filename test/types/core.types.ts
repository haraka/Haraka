// The 00 §4.2 sketches, written against the plugin-author entry point.
import { accept, defineCheck, definePlugin, reject, tempfail } from 'haraka'

export const rcptAllow = definePlugin({
  name: 'rcpt-allow',
  config: { file: 'rcpt-allow.ini', schema: { main: { domains: 'list', max_rcpts: 'int=100' } } },
  hooks: {
    rcpt(ctx, rcpt) {
      const { domains, max_rcpts } = ctx.config.main
      if (ctx.txn.rcpts.length >= max_rcpts) return reject(452, '4.5.3', 'Too many recipients')
      if (rcpt.address.host && domains.includes(rcpt.address.host)) return accept()
    },
    capabilities(_ctx, caps) {
      return [...caps, 'X-FOO']
    },
    async lookup_rdns(ctx) {
      const a = await ctx.dns.resolve(`${ctx.remote.ip}.in-addr.arpa`, 'PTR')
      return a.records[0] ?? null
    },
    disconnect(ctx) {
      ctx.log.info('bye')
    },
  },
})

export const spf = defineCheck({
  name: 'spf',
  phase: 'mail',
  needs: ['remote.ip', 'helo', 'envelope.mailFrom'],
  defaults: { 'mfrom=fail': 'reject 550 5.7.23', 'mfrom=temperror': 'tempfail' },
  async run(ctx, { ip, mailFrom, helo }) {
    ctx.headers.add('Received-SPF', `${ip} ${helo} ${mailFrom.host}`)
    return { mfrom: 'fail' as 'pass' | 'fail' | 'temperror', reason: 'x' }
  },
  policy(_ctx, f) {
    if (f.mfrom === 'temperror') return tempfail(451, '4.7.24', 'try later')
  },
})

// @ts-expect-error connect may not discard
export const bad = definePlugin({ name: 'x', hooks: { connect: () => ({ action: 'discard' }) } })

// @ts-expect-error lifecycle hooks return nothing
export const badLifecycle = definePlugin({ name: 'y', hooks: { rset: () => reject(550, '5.7.1', 'no') } })
