import { definePlugin, parseAddress, reject, tempfail } from 'haraka'

export default definePlugin({
  name: 'dnsbl_lite',
  config: {
    file: 'dnsbl_lite.ini',
    schema: {
      main: { text: 'string=Listed', max: 'int=3' },
      routes: 'map<string>',
      '*': { max: 'int=3' },
    },
    files: {
      zones: { file: 'dnsbl_lite.zones', format: 'list' },
      aliases: { file: 'dnsbl_lite.aliases.json', format: 'json', schema: { aliases: 'map<email>' } },
    },
    defaults: new URL('./config/', import.meta.url),
  },
  hooks: {
    connect(ctx) {
      const { zones } = ctx.config.files
      const zone = zones.find((prefix) => ctx.session.remote.ip.startsWith(prefix))
      if (zone === undefined) return
      return reject(554, '5.7.1', ctx.config.routes[zone] ?? ctx.config.main.text)
    },
    rcpt(ctx, rcpt) {
      const { aliases } = ctx.config.files.aliases
      const target = aliases[rcpt.address.address]
      if (target !== undefined) ctx.txn.envelope.replaceRecipient(ctx.txn.rcpts.length - 1, parseAddress(target))
      const max = ctx.config[rcpt.address.host ?? '']?.max ?? ctx.config.main.max
      if (ctx.txn.rcpts.length > max) return tempfail(452, '4.5.3', 'Too many recipients')
    },
  },
})
