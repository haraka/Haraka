import { definePlugin, redisServiceRef, tempfail } from 'haraka'

export default definePlugin({
  name: 'conn_count',
  config: {
    file: 'conn_count.ini',
    schema: { main: { max: 'int=3', window: 'int=60' } },
  },
  hooks: {
    async connect(ctx) {
      const redis = ctx.services.get(redisServiceRef)
      const key = `conn_count:${ctx.session.remote.ip}`
      const [count] = await redis.multi().incr(key).expire(key, ctx.config.main.window).exec()
      if (count > ctx.config.main.max) return tempfail(421, '4.7.0', 'Too many connections from your address')
    },
  },
})
