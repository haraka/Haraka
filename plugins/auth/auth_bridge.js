// Bridge AUTH requests to SMTP server

import * as net_utils from '@haraka/net-utils'

export function register() {
    this.inherits('auth/auth_proxy')
    this.load_flat_ini()
}

export function load_flat_ini() {
    this.cfg = this.config.get('smtp_bridge.ini', () => {
        this.load_flat_ini()
    })
}

export function check_plain_passwd(connection, user, passwd, cb) {
    const { host, port } = this.cfg.main
    let ep
    try {
        ep = net_utils.Endpoint.parse(host, port || 25)
    } catch (err) {
        connection.logerror(this, `invalid host: ${err.message}`)
        return cb(false)
    }
    this.try_auth_proxy(connection, `${ep}`, user, passwd, cb)
}
