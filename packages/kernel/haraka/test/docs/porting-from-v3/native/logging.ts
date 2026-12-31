import { definePlugin } from 'haraka'

export default definePlugin({
  name: 'logging',
  hooks: {
    connect(ctx) {
      ctx.log.info('checked', { listener: ctx.session.listener.name })
    },
  },
})
