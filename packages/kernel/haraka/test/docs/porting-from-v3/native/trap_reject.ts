import { definePlugin, reject } from 'haraka'

export const naive = definePlugin({
  name: 'trap_reject',
  hooks: {
    data_post(ctx) {
      const subject = ctx.headers.first('Subject') ?? ''
      if (subject.includes('lottery')) reject(550, '5.7.1', 'No lottery')
    },
  },
})

export default definePlugin({
  name: 'trap_reject',
  hooks: {
    data_post(ctx) {
      const subject = ctx.headers.first('Subject') ?? ''
      if (subject.includes('lottery')) return reject(550, '5.7.1', 'No lottery')
    },
  },
})
