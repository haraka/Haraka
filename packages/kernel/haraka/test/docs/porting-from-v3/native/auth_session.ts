import { definePlugin, reject } from 'haraka'

export default definePlugin({
  name: 'auth_session',
  hooks: {
    mail(ctx) {
      return reject(550, '5.7.1', JSON.stringify([ctx.session.auth?.username, ctx.session.auth?.mechanism]))
    },
  },
})
