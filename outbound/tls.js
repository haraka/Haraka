import net from 'node:net'

import config from '@haraka/config'
import * as hkredis from 'haraka-plugin-redis'

import logger from '../logger.js'
import tls_socket from '../tls_socket.js'

class OutboundTLS {
    constructor() {
        this.config = config
        this.name = 'OutboundTLS'
        logger.add_log_methods(this)
    }

    test_config(tls_config, our_config) {
        tls_socket.config = tls_config
        this.config = our_config
    }

    load_config() {
        const tls_cfg = tls_socket.load_tls_ini({ role: 'client' })
        this.cfg = tls_socket.load_plugin_tls_options(tls_cfg.outbound || {})
        this.cfg.redis = tls_cfg.redis // outbound-only: TLS NO-GO db (don't clone — has methods)
    }

    async init() {
        this.load_config()
        // changing this var in-flight won't work
        if (this.cfg.redis && !this.cfg.redis.disable_for_failed_hosts) return
        logger.debug(this, 'Will disable outbound TLS for failing TLS hosts')
        Object.assign(this, hkredis)
        this.merge_redis_ini()
        await new Promise((resolve, reject) => {
            this.init_redis_plugin(resolve).catch(reject)
        })
    }

    get_tls_options(mx) {
        // do NOT set servername to an IP address
        if (net.isIP(mx.exchange)) {
            // when mx.exchange looked up in DNS, from_dns has the hostname
            if (mx.from_dns) return { ...this.cfg, servername: mx.from_dns }
            return { ...this.cfg }
        } else {
            // mx.exchange is a hostname
            return { ...this.cfg, servername: mx.exchange }
        }
    }

    /**
     * @param {string} host
     * @returns {Promise<string|null>} when host was marked as failing TLS, or null to try TLS.
     *   Never rejects: a Redis error means try TLS.
     */
    async check_tls_nogo(host) {
        if (!this.cfg?.redis?.disable_for_failed_hosts) return null

        try {
            return (await this.db.get(`no_tls_out|${host}`)) || null
        } catch (err) {
            logger.debug(this, `Redis returned error: ${err}`)
            return null
        }
    }

    /**
     * @param {string} host
     * @returns {Promise<void>} never rejects, so a Redis error doesn't hold delivery
     */
    async mark_tls_nogo(host) {
        if (!this.cfg?.redis?.disable_for_failed_hosts) return
        const expiry = this.cfg.redis.disable_expiry || 604800

        logger.notice(this, `TLS connection failed. Marking ${host} as non-TLS for ${expiry} seconds`)

        try {
            await this.db.setEx(`no_tls_out|${host}`, expiry, new Date().toISOString())
        } catch (err) {
            logger.error(this, `Redis returned error: ${err}`)
        }
    }
}

const obtls = new OutboundTLS()

export default obtls
export { obtls as 'module.exports' }
