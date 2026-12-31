import { definePlugin } from 'haraka'

export const recorded: { v3?: unknown; native?: unknown } = {}

export default definePlugin({
  name: 'members',
  hooks: {
    data_post(ctx) {
      recorded.v3 = ctx.txn.notes.members
      recorded.native = {
        'remote.ip': ctx.session.remote.ip,
        'remote.port': ctx.session.remote.port,
        'remote.host': ctx.session.remote.host,
        'remote.is_private': ctx.session.remote.isPrivate,
        'local.port': ctx.session.local.port,
        'hello.host': ctx.session.hello?.host,
        relaying: ctx.session.relaying,
        'tls.enabled': ctx.session.tls !== null,
        uuid: ctx.session.id,
        'transaction.uuid': ctx.txn.id,
        'mail_from.address': ctx.txn.mailFrom?.address,
        'rcpt_to.address': ctx.txn.rcpts[0]?.address.address,
        'rcpt_to.host': ctx.txn.rcpts[0]?.address.host,
        'rcpt_to.user': ctx.txn.rcpts[0]?.address.user,
        'header.get': ctx.headers.first('X-A'),
        'header.get_all': ctx.headers.get('X-A'),
        'header.get_decoded': ctx.headers.decoded('Subject')[0],
        data_bytes: ctx.txn.body?.size,
        notes: ctx.session.notes.greeted,
        'transaction.notes': ctx.txn.notes.score,
        results: ctx.results.of('seed')?.pass,
        'connection.results': ctx.session.results.get('seed')?.fail,
      }
    },
  },
})
