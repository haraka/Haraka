import util from 'node:util'

import * as utils from '@haraka/utils'
import * as net_utils from '@haraka/net-utils'

import tls_socket from '../tls_socket.js'
import logger from '../logger.js'
import obc from './config.js'

const client_pool = {}

client_pool.name = 'outbound'

// Get a socket for the given attributes.
client_pool.get_client = function (mx, callback) {
    const socketArgs = mx.path ? { path: mx.path } : { port: mx.port, host: mx.exchange, localAddress: mx.bind }

    const socket = tls_socket.connect(socketArgs)
    net_utils.add_line_processor(socket)

    socket.name = `outbound::${new net_utils.Endpoint(socketArgs)}${mx.bind ? ` from ${mx.bind}` : ''}`
    socket.__uuid = utils.uuid()
    socket.setTimeout(obc.cfg.connect_timeout * 1000)

    logger.debug(client_pool, `created ${socket.name}`, { uuid: socket.__uuid })

    socket.once('connect', () => {
        socket.removeAllListeners('error') // these get added after callback
        socket.removeAllListeners('timeout')
        callback(null, socket)
    })

    socket.once('error', (err) => {
        socket.end()
        socket.removeAllListeners()
        socket.destroy()
        const errMsg = err.message
            ? err.message
            : err instanceof AggregateError
              ? err.errors.map((e) => e.message).join(', ')
              : util.inspect(err, { depth: 3 })
        callback(errMsg, null)
    })

    socket.once('timeout', () => {
        socket.end()
        socket.removeAllListeners()
        socket.destroy()
        callback(`connection timed out to ${socket.name}`, null)
    })
}

client_pool.release_client = (socket) => {
    logger.debug(client_pool, `release_client: ${socket.name}`)
    socket.removeAllListeners()
    socket.destroy()
}

export default client_pool
export { client_pool as 'module.exports' }
