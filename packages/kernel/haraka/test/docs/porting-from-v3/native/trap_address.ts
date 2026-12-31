import { definePlugin, reject } from 'haraka'

export const naive = definePlugin({
  name: 'trap_address',
  hooks: {
    rcpt(ctx, rcpt) {
      // @ts-expect-error rcpt.address is an Address, not a string
      if (rcpt.address === 'blocked@example.com') return reject(550, '5.7.1', 'Blocked')
    },
  },
})

export default definePlugin({
  name: 'trap_address',
  hooks: {
    rcpt(ctx, rcpt) {
      if (rcpt.address.address === 'blocked@example.com') return reject(550, '5.7.1', 'Blocked')
    },
  },
})
