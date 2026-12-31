import { createServiceRef, definePlugin, reject } from 'haraka'

const counterRef = createServiceRef<{ next(): number }>('porting.counter')

export const provider = definePlugin({
  name: 'counter',
  setup(env) {
    let count = 0
    env.provideService(counterRef, { next: () => ++count })
  },
})

export const consumer = definePlugin({
  name: 'counted',
  hooks: {
    mail(ctx) {
      return reject(550, '5.7.1', `message ${ctx.services.get(counterRef).next()}`)
    },
  },
})
