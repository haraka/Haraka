import { definePlugin, reject } from 'haraka'

export const answered: string[] = []

export default definePlugin({
  name: 'after_reply',
  hooks: {
    data_post(ctx) {
      if (ctx.headers.has('X-Spam')) return reject(550, '5.7.1', 'Spam')
    },
    queue_ok(ctx, receipt, reply) {
      answered.push(`${receipt.id} ${reply}`)
    },
  },
})
