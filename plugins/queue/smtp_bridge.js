// Bridge to an SMTP server
// Overrides the MX and sets the same AUTH user and password

export function register() {
    this.load_flat_ini()
}

export function load_flat_ini() {
    this.cfg = this.config.get('smtp_bridge.ini', () => {
        this.load_flat_ini()
    })
}

export const hook_data_post = (next, connection) => {
    const txn = connection?.transaction
    if (!txn) return next()

    // Copy auth notes to transaction notes so they're available in hmail.todo.notes
    txn.notes.auth_user = connection.notes.auth_user
    txn.notes.auth_passwd = connection.notes.auth_passwd
    return next()
}

export function hook_route(next, hmail) {
    const { host, port, auth_type } = this.cfg.main
    const { auth_user, auth_passwd } = hmail.todo.notes
    next(OK, { relay: { host, port, auth_type, auth_user, auth_pass: auth_passwd } })
}
