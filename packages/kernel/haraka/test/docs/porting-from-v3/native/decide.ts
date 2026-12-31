import { accept, definePlugin, reject, tempfail } from 'haraka'

export default definePlugin({
  name: 'decide',
  hooks: {
    rcpt(ctx, rcpt) {
      const { user } = rcpt.address
      if (user === 'deny') return reject(550, '5.7.1', 'No')
      if (user === 'soft') return tempfail(450, '4.7.1', 'Later')
      if (user === 'bye') return reject(550, '5.7.1', 'Goodbye', { disconnect: true })
      if (user === 'softbye') return tempfail(421, '4.7.1', 'Back later', { disconnect: true })
      if (user === 'ok') return accept()
    },
  },
})
