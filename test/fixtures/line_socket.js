import events from 'node:events'
import * as fixtures from '@haraka/test-fixtures'

const line_socket = {}
const { stub } = fixtures.stub

class Socket extends events.EventEmitter {
    constructor(port, host) {
        super()
        this.port = port
        this.host = host
        this.setTimeout = stub()
        this.setKeepAlive = stub()
        this.destroy = stub()
        this.end = stub()
    }
}

line_socket.Socket = Socket

line_socket.connect = (port, host) => new Socket(port, host)

export default line_socket
export { line_socket as 'module.exports' }
