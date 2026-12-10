import { definePlugin, tempfail } from 'haraka'

export const p = definePlugin({
  name: 'mx',
  hooks: {
    get_mx(ctx, domain) {
      if (domain === 'x') return tempfail(451, '4.4.4', 'no')
      ctx.log.info(ctx.delivery.item.id)
      return [{ exchange: 'mx', priority: 0, port: 25, lmtp: false, fromDns: false }]
    },
    deferred(_ctx, info) {
      if (info.delayMs > 1) return { action: 'discard' }
    },
    delayed(ctx, info) {
      ctx.log.info(`retry in ${info.retryAfterMs}ms for ${info.rcpts.length}`)
    },
  },
})
