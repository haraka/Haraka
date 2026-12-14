import crypto from 'node:crypto'

export function hook_init_child(next) {
    Math.seedrandom(crypto.randomBytes(256).toString('hex'))
    this.logdebug('reseeded rng')
    next()
}
