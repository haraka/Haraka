import { definePlugin } from 'haraka'

export default definePlugin({
  name: 'headers_edit',
  hooks: {
    data_post(ctx) {
      ctx.headers.add('X-End', '1')
      ctx.headers.prepend('X-Top', '1')
      ctx.headers.remove('X-Old')
    },
  },
})
