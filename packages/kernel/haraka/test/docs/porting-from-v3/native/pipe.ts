import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { definePlugin, reject } from 'haraka'

export default definePlugin({
  name: 'pipe',
  hooks: {
    async data_post(ctx) {
      if (ctx.txn.body === null) return
      const chunks: Buffer[] = []
      const sink = new Writable({
        write(chunk: Buffer, encoding, done) {
          chunks.push(chunk)
          done()
        },
      })
      await pipeline(Readable.fromWeb(ctx.txn.body.stream({ lineEndings: 'lf', skipHeaders: true })), sink)
      return reject(550, '5.7.1', JSON.stringify(Buffer.concat(chunks).toString()))
    },
  },
})
