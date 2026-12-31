import { definePlugin } from 'haraka'

export default definePlugin({
  name: 'relay',
  hooks: {
    connect(ctx) {
      ctx.session.setRelaying(true)
    },
  },
})

export const assigned = definePlugin({
  name: 'relay',
  hooks: {
    connect(ctx) {
      // @ts-expect-error relaying has no setter
      ctx.session.relaying = true
    },
  },
})
