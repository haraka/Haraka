import { definePlugin, reject } from 'haraka'

export const naive = definePlugin({
  name: 'trap_headers',
  hooks: {
    data_post(ctx) {
      // @ts-expect-error get returns an array
      const subject = ctx.headers.get('Subject').toLowerCase()
      if (subject.includes('lottery')) return reject(550, '5.7.1', 'No lottery')
    },
  },
})

export default definePlugin({
  name: 'trap_headers',
  hooks: {
    data_post(ctx) {
      const subject = (ctx.headers.first('Subject') ?? '').toLowerCase()
      if (subject.includes('lottery')) return reject(550, '5.7.1', 'No lottery')
    },
  },
})
