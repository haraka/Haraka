import { definePlugin } from 'haraka'

export const short = definePlugin({
  name: 'caps',
  hooks: {
    capabilities() {
      return ['X-CUSTOM']
    },
  },
})

export default definePlugin({
  name: 'caps',
  hooks: {
    capabilities(ctx, capabilities) {
      return [...capabilities, 'X-CUSTOM']
    },
  },
})
