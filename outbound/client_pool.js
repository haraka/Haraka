import util from 'node:util'

import * as utils from '@haraka/utils'
import * as net_utils from '@haraka/net-utils'

import tls_socket from '../tls_socket.js'
import logger from '../logger.js'
import obc from './config.js'

const client_pool = {}

client_pool.name = 'outbound'

/**
 * @returns {Promise<import('node:net').Socket>} a connected socket; rejects with the
 *   reason the connection failed or timed out
 */
client_pool.get_client = (mx, ...rest) => {
    // a callback would never be called, so fail loudly for callback-style callers
    if (rest.length) throw new TypeError('get_client() takes no callback; await it')
    return new Promise((resolve, reject) => {
        const socketArgs = mx.path ? { path: mx.path } : { port: mx.port, host: mx.exchange, localAddress: mx.bind }

        const socket = tls_socket.connect(socketArgs)
        net_utils.add_line_processor(socket)

        socket.name = `outbound::${new net_utils.Endpoint(socketArgs)}${mx.bind ? ` from ${mx.bind}` : ''}`
        socket.__uuid = utils.uuid()
        socket.setTimeout(obc.cfg.connect_timeout * 1000)

        logger.debug(client_pool, `created ${socket.name}`, { uuid: socket.__uuid })

        socket.once('connect', () => {
            // the caller adds its own
            socket.removeAllListeners('error')
            socket.removeAllListeners('timeout')
            resolve(socket)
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
            reject(new Error(errMsg))
        })

        socket.once('timeout', () => {
            socket.end()
            socket.removeAllListeners()
            socket.destroy()
            reject(new Error(`connection timed out to ${socket.name}`))
        })
    })
}

client_pool.release_client = (socket) => {
    logger.debug(client_pool, `release_client: ${socket.name}`)
    socket.removeAllListeners()
    socket.destroy()
}

export default client_pool
export { client_pool as 'module.exports' }
