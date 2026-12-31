import { buildAddress, definePlugin } from 'haraka'

export default definePlugin({
  name: 'strip_tag',
  hooks: {
    data_post(ctx) {
      for (const [i, { address }] of ctx.txn.rcpts.entries()) {
        const user = (address.user ?? '').replace(/\+.*$/, '')
        if (user !== address.user) ctx.txn.envelope.replaceRecipient(i, buildAddress(user, address.host ?? ''))
      }
    },
  },
})
