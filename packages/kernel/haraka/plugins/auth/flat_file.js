// Auth against a flat file

export function register() {
    this.inherits('auth/auth_base')
    this.load_flat_ini()

    if (this.cfg.core.constrain_sender) {
        this.register_hook('mail', 'constrain_sender')
    }
}

export function load_flat_ini() {
    this.cfg = this.config.get(
        'auth_flat_file.ini',
        {
            booleans: ['+core.constrain_sender'],
        },
        () => {
            this.load_flat_ini()
        },
    )

    if (this.cfg.users === undefined) this.cfg.users = {}
}

export function hook_capabilities(next, connection) {
    if (!connection.tls.enabled) return next()

    const methods = this.cfg.core?.methods ? this.cfg.core.methods.split(',') : null
    if (methods && methods.length > 0) {
        connection.capabilities.push(`AUTH ${methods.join(' ')}`)
        connection.notes.allowed_auth_methods = methods
    }
    next()
}

export function get_plain_passwd(user, connection, cb) {
    if (Object.hasOwn(this.cfg.users, user) && this.cfg.users[user]) {
        return cb(this.cfg.users[user].toString())
    }

    cb()
}
