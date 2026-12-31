import { definePlugin, reject } from 'haraka'

export const naive = definePlugin({
  name: 'trap_this',
  hooks: {
    mail(ctx, from) {
      // @ts-expect-error there is no this.recent
      if (this.recent.has(from.address)) return reject(550, '5.7.1', 'Seen before')
      // @ts-expect-error there is no this.recent
      this.recent.add(from.address)
    },
  },
})

const recent = new Set<string>()

export default definePlugin({
  name: 'trap_this',
  hooks: {
    mail(ctx, from) {
      if (recent.has(from.address)) return reject(550, '5.7.1', 'Seen before')
      recent.add(from.address)
    },
  },
})
