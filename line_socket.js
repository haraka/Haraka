// Back-compat shim. The Socket class lives in @haraka/net-utils as LineSocket;
// the line-processing helper is `add_line_processor` there. The connect()
// helper stays here because it depends on Haraka's tls_socket.

import { LineSocket, add_line_processor } from '@haraka/net-utils'

import tls_socket from './tls_socket.js'

const line_socket = {}

line_socket.Socket = LineSocket

// New interface - uses TLS
line_socket.connect = (port, host) => {
    let options = {}
    if (typeof port === 'object') {
        options = port
    } else {
        options.port = port
        options.host = host
    }
    const sock = tls_socket.connect(options)
    add_line_processor(sock)
    return sock
}

export default line_socket
export { line_socket as 'module.exports' }
