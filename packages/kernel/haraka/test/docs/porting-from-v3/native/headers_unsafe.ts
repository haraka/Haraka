import { definePlugin } from 'haraka'

export default definePlugin({
  name: 'headers_unsafe',
  hooks: {
    data_post(ctx) {
      ctx.headers.add('Bad Name', 'v')
    },
  },
})
