import cluster from 'node:cluster'
import { createRequire } from 'node:module'
import crypto from 'node:crypto'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import stream from 'node:stream'
import tls from 'node:tls'
import util from 'node:util'

// npm packages
import config from '@haraka/config'
import Notes from '@haraka/notes'

import log from './logger.js'

const tls_socket = {}

tls_socket.config = config // exported for tests

const certsByHost = new Notes()
// keyed by the client's SNI servername, so no inherited members
const ctxByHost = Object.create(null)
// hosts whose certs were loaded from config/tls, each with its { cert, key } files
let dir_hosts = new Map()
let dir_load_started = 0
let dir_load_applied = 0
let default_ctx_load = 0
// @haraka/ocsp is optional: load it only when requestOCSP is on
const require = createRequire(import.meta.url)
let ocsp
let ocspCache

// STARTTLS listeners with different requireAuthorized ports share these contexts;
// a session ticket issued on one port must not skip another port's client-cert check.
function createSecureContext(opts) {
    return tls.createSecureContext({
        ...opts,
        secureOptions: (opts.secureOptions ?? 0) | crypto.constants.SSL_OP_NO_TICKET,
    })
}

// provides a common socket for attaching
// and detaching from either main socket, or crypto socket
class pluggableStream extends stream.Stream {
    constructor(socket) {
        super()
        this.readable = this.writable = true
        this._timeout = 0
        this._keepalive = false
        this._writeState = true
        this._pending = []
        this._pendingCallbacks = []
        if (socket) this.attach(socket)
    }

    pause() {
        if (this.targetsocket.pause) {
            this.targetsocket.pause()
            this.readable = false
        }
    }

    resume() {
        if (this.targetsocket.resume) {
            this.readable = true
            this.targetsocket.resume()
        }
    }

    attach(socket) {
        this.targetsocket = socket
        this.targetsocket.on('data', (data) => {
            this.emit('data', data)
        })
        this.targetsocket.on('connect', (a, b) => {
            this.emit('connect', a, b)
        })
        this.targetsocket.on('secureConnect', (a, b) => {
            this.emit('secureConnect', a, b)
            this.emit('secure', a, b)
        })
        this.targetsocket.on('secure', (a, b) => {
            this.emit('secure', a, b)
        })
        this.targetsocket.on('end', () => {
            this.writable = this.targetsocket.writable
            this.emit('end')
        })
        this.targetsocket.on('close', (had_error) => {
            this.writable = this.targetsocket.writable
            this.emit('close', had_error)
        })
        this.targetsocket.on('drain', () => {
            this.emit('drain')
        })
        this.targetsocket.once('error', (exception) => {
            this.writable = this.targetsocket.writable
            if (this.listenerCount('error') > 0) this.emit('error', exception)
        })
        this.targetsocket.on('timeout', () => {
            this.emit('timeout')
        })
        if (this.targetsocket.remotePort) {
            this.remotePort = this.targetsocket.remotePort
        }
        if (this.targetsocket.remoteAddress) {
            this.remoteAddress = this.targetsocket.remoteAddress
        }
        if (this.targetsocket.localPort) {
            this.localPort = this.targetsocket.localPort
        }
        if (this.targetsocket.localAddress) {
            this.localAddress = this.targetsocket.localAddress
        }
    }

    // RFC 3207 §4.2: no TLS within TLS
    refuseUpgrade() {
        if (!this.cleartext) return false
        this.destroy()
        // emitting 'error' with no listener throws
        if (this.listenerCount('error') > 0) this.emit('error', new Error('TLS already active'))
        return true
    }

    clean() {
        if (this.targetsocket?.removeAllListeners) {
            for (const name of ['data', 'secure', 'secureConnect', 'end', 'close', 'error', 'drain']) {
                this.targetsocket.removeAllListeners(name)
            }
            // an unheard error on the detached socket would be an uncaughtException
            this.targetsocket.on('error', () => {})
        }
        this.targetsocket = {}
        this.targetsocket.write = () => {}
    }

    get writableNeedDrain() {
        return this.targetsocket.writableNeedDrain
    }

    write(data, encoding, callback) {
        if (this.targetsocket.write) {
            return this.targetsocket.write(data, encoding, callback)
        }
        return false
    }

    end(data, encoding) {
        if (this.targetsocket.end) {
            return this.targetsocket.end(data, encoding)
        }
    }

    destroySoon() {
        if (this.targetsocket.destroySoon) {
            return this.targetsocket.destroySoon()
        }
    }

    destroy() {
        if (this.targetsocket.destroy) {
            return this.targetsocket.destroy()
        }
    }

    setKeepAlive(bool) {
        this._keepalive = bool
        return this.targetsocket.setKeepAlive(bool)
    }

    setNoDelay(/* true||false */) {}

    unref() {
        return this.targetsocket.unref()
    }

    setTimeout(timeout) {
        this._timeout = timeout
        return this.targetsocket.setTimeout(timeout)
    }

    isEncrypted() {
        return this.targetsocket.encrypted
    }

    isSecure() {
        return this.targetsocket.encrypted && this.targetsocket.authorized
    }
}

tls_socket.parse_x509 = async (string) => {
    const res = {}
    if (!string) return res

    const keyRe = /([-]+BEGIN (?:\w+ )?PRIVATE KEY[-]+[^-]*[-]+END (?:\w+ )?PRIVATE KEY[-]+)/gm
    res.keys = string.match(keyRe)

    const certRe = /([-]+BEGIN CERTIFICATE[-]+[^-]*[-]+END CERTIFICATE[-]+)/gm
    res.chain = string.match(certRe)

    if (res.chain?.length) {
        const cert = new crypto.X509Certificate(res.chain[0])
        res.expire = new Date(cert.validTo)

        const names = []
        // a multi-valued RDN prints as "O=Test + CN=mx.example.com"
        const cn = /(?:^| \+ )CN=([^/\s,\\]+)/m.exec(cert.subject ?? '')
        if (cn) names.push(cn[1])
        for (const [, name] of (cert.subjectAltName ?? '').matchAll(/DNS:([^\s,"]+)/g)) {
            if (!names.includes(name)) names.push(name)
        }
        if (names.length) res.names = names
    }

    return res
}

tls_socket.load_tls_ini = (opts) => {
    log.info('loading tls.ini')

    const cfg = tls_socket.config.get(
        'tls.ini',
        {
            booleans: [
                '-redis.disable_for_failed_hosts',

                // wildcards match in any section and are not initialized
                '*.requestCert',
                '*.rejectUnauthorized',
                '*.honorCipherOrder',
                '*.enableOCSPStapling',
                '*.requestOCSP',

                // explicitely declared booleans are initialized
                '+main.requestCert',
                '-main.rejectUnauthorized',
                '+main.honorCipherOrder',
                '-main.requestOCSP',
                '-main.mutual_tls',
            ],
        },
        () => {
            tls_socket.load_tls_ini()
        },
    )

    if (cfg.no_tls_hosts === undefined) cfg.no_tls_hosts = Object.create(null)
    if (cfg.mutual_auth_hosts === undefined) cfg.mutual_auth_hosts = Object.create(null)
    if (cfg.mutual_auth_hosts_exclude === undefined) cfg.mutual_auth_hosts_exclude = Object.create(null)

    if (cfg.main.enableOCSPStapling !== undefined) {
        log.error('deprecated setting enableOCSPStapling in tls.ini')
        cfg.main.requestOCSP = cfg.main.enableOCSPStapling
    }

    if (ocsp === undefined && cfg.main.requestOCSP) {
        try {
            ocsp = require('@haraka/ocsp')
            log.debug('ocsp loaded')
            ocspCache = new ocsp.Cache()
        } catch (ignore) {
            log.notice('OCSP Stapling not available.')
        }
    }

    if (cfg.main.requireAuthorized === undefined) {
        cfg.main.requireAuthorized = []
    } else if (!Array.isArray(cfg.main.requireAuthorized)) {
        cfg.main.requireAuthorized = [cfg.main.requireAuthorized]
    }

    if (!Array.isArray(cfg.main.no_starttls_ports)) cfg.main.no_starttls_ports = []

    tls_socket.cfg = cfg

    if (!opts || opts.role === 'server') {
        tls_socket.applySocketOpts('*')
        tls_socket.load_default_opts()
    }

    return cfg
}

// Build a client tls_options, merges a consumers own [tls] section
// over tls.ini [main].
tls_socket.load_plugin_tls_options = (plugin_tls_cfg = {}) => {
    const tls_cfg = tls_socket.load_tls_ini({ role: 'client' })
    const cfg = JSON.parse(JSON.stringify(plugin_tls_cfg))

    // Inheritance from tls.ini [main] deliberately omits no_tls_hosts: the
    // [main].no_tls_hosts list is documented as inbound-only; outbound and
    // queue plugins should opt in explicitly via their own section.
    const inheritable_opts = [
        'key',
        'cert',
        'ciphers',
        'minVersion',
        'dhparam',
        'requestCert',
        'honorCipherOrder',
        'rejectUnauthorized',
        'force_tls_hosts',
    ]
    for (const opt of inheritable_opts) {
        if (cfg[opt] !== undefined) continue // set in plugin [tls]
        if (tls_cfg.main[opt] === undefined) continue // unset in tls.ini [main]
        cfg[opt] = tls_cfg.main[opt]
    }

    // Resolve key/cert/dhparam file references to buffers. Drop empty results
    // so we never pass null to tls.connect.
    for (const k of ['key', 'cert', 'dhparam']) {
        if (!cfg[k]) {
            delete cfg[k]
            continue
        }
        const ref = Array.isArray(cfg[k]) ? cfg[k][0] : cfg[k]
        const bin = tls_socket.config.get(ref, 'binary')
        if (bin) cfg[k] = bin
        else delete cfg[k]
    }

    for (const k of ['no_tls_hosts', 'force_tls_hosts']) {
        if (!cfg[k]) {
            cfg[k] = []
            continue
        }
        if (!Array.isArray(cfg[k])) cfg[k] = [cfg[k]]
    }

    return cfg
}

// https://nodejs.org/api/tls.html#tls_new_tls_tlssocket_socket_options
const TLSSocketOptions = [
    // 'server'        // manually added
    'isServer',
    'requestCert',
    'rejectUnauthorized',
    'NPNProtocols',
    'ALPNProtocols',
    'session',
    'requestOCSP',
    'secureContext',
    'SNICallback',
]

// https://nodejs.org/api/tls.html#tls_tls_createsecurecontext_options
const createSecureContextOptions = [
    'key',
    'cert',
    'dhparam',
    'pfx',
    'passphrase',
    'ca',
    'crl',
    'ciphers',
    'minVersion',
    'honorCipherOrder',
    'ecdhCurve',
    'secureProtocol',
    'secureOptions',
    'sessionIdContext',
]

tls_socket.applySocketOpts = (name) => {
    for (const opt of [...TLSSocketOptions, ...createSecureContextOptions]) {
        if (tls_socket.cfg[name] && tls_socket.cfg[name][opt] !== undefined) {
            // if the setting exists in tls.ini [name]
            certsByHost.set([name, opt], tls_socket.cfg[name][opt])
        } else if (tls_socket.cfg.main[opt] !== undefined) {
            // save settings in tls.ini [main] to each CN
            certsByHost.set([name, opt], tls_socket.cfg.main[opt])
        } else {
            // defaults
            switch (opt) {
                case 'sessionIdContext':
                    certsByHost.set([name, opt], 'haraka')
                    break
                case 'isServer':
                    certsByHost.set([name, opt], true)
                    break
                case 'key':
                    certsByHost.set([name, opt], 'tls_key.pem')
                    break
                case 'cert':
                    certsByHost.set([name, opt], 'tls_cert.pem')
                    break
                case 'dhparam':
                    certsByHost.set([name, opt], 'dhparams.pem')
                    break
                case 'SNICallback':
                    certsByHost.set([name, opt], tls_socket.SNICallback)
                    break
            }
        }
    }
}

tls_socket.load_default_opts = () => {
    const cfg = certsByHost['*']

    if (cfg.dhparam && typeof cfg.dhparam === 'string') {
        log.debug(`loading dhparams from ${cfg.dhparam}`)
        certsByHost.set('*.dhparam', tls_socket.config.get(cfg.dhparam, 'binary'))
    }

    if (cfg.ca && typeof cfg.ca === 'string') {
        log.info(`loading CA certs from ${cfg.ca}`)
        certsByHost.set('*.ca', tls_socket.config.get(cfg.ca, 'binary'))
    }

    // make non-array key/cert option into Arrays with one entry
    if (!Array.isArray(cfg.key)) cfg.key = [cfg.key]
    if (!Array.isArray(cfg.cert)) cfg.cert = [cfg.cert]

    if (cfg.key.length !== cfg.cert.length) {
        log.error(`number of keys (${cfg.key.length}) not equal to certs (${cfg.cert.length}).`)
    }

    // if key file has already been loaded, it'll be a Buffer.
    if (typeof cfg.key[0] === 'string') {
        // turn key/cert file names into actual key/cert binary data
        const asArray = cfg.key.map((keyFileName) => {
            if (!keyFileName) return
            const key = tls_socket.config.get(keyFileName, 'binary')
            if (!key) {
                log.error(`tls key ${path.join(tls_socket.config.root_path, keyFileName)} could not be loaded.`)
            }
            return key
        })
        certsByHost.set('*.key', asArray)
    }

    if (typeof cfg.cert[0] === 'string') {
        const asArray = cfg.cert.map((certFileName) => {
            if (!certFileName) return
            const cert = tls_socket.config.get(certFileName, 'binary')
            if (!cert) {
                log.error(`tls cert ${path.join(tls_socket.config.root_path, certFileName)} could not be loaded.`)
            }
            return cert
        })
        certsByHost.set('*.cert', asArray)
    }

    // a reload without a usable key or cert must not keep serving the old context
    const load = ++default_ctx_load
    delete ctxByHost['*']
    if (cfg.cert[0] && cfg.key[0]) {
        tls_socket.tls_valid = true

        // now that all opts are applied, generate TLS context
        if (certsByHost['*'].dhparam) {
            ctxByHost['*'] = createSecureContext(cfg)
            return
        }
        tls_socket
            .ensureDhparams()
            .then((ready) => {
                // a later load has replaced or removed the default context
                if (ready && load === default_ctx_load) ctxByHost['*'] = createSecureContext(cfg)
            })
            .catch((err) => {
                log.error(`Loading the default TLS context failed: ${err.message}`)
                if (load === default_ctx_load) tls_socket.tls_valid = false
            })
    }
}

tls_socket.SNICallback = function (servername, sniDone) {
    log.debug(`SNI servername: ${servername}`)

    sniDone(null, ctxByHost[servername] || ctxByHost['*'])
}

// A reload must not keep serving certs that are gone from config/tls, but a file caught half
// written, or a key and cert that don't match yet, must not take down a working host.
// on_disk: each file, with the names of the cert it holds
function remove_dir_hosts(built, on_disk) {
    for (const [cn, file] of dir_hosts) {
        const names = on_disk.get(file.cert)
        if (cn === '*' || built.has(cn)) continue
        if (on_disk.has(file.cert) && on_disk.has(file.key) && (names?.includes(cn) ?? true)) {
            log.error(`no usable TLS cert for ${cn} in ${file.cert}, still serving the one loaded before`)
            built.set(cn, file)
            continue
        }
        log.info(`removed TLS cert for ${cn}`)
        delete ctxByHost[cn]
        delete certsByHost[cn]
    }
    dir_hosts = built
}

// OpenSSL lets a key and cert of different types (RSA, EC) through createSecureContext
function assert_key_matches({ cert, key, passphrase }) {
    const private_key = crypto.createPrivateKey({ key, passphrase })
    if (!new crypto.X509Certificate(cert).checkPrivateKey(private_key)) throw new Error('key does not match the cert')
}

tls_socket.get_certs_dir = async (tlsDir) => {
    const load = ++dir_load_started
    const r = {}
    const on_disk = new Map()
    const watcher = async () => {
        tls_socket.get_certs_dir(tlsDir)
    }
    const dirOpts = { type: 'binary', watchCb: watcher }

    let files = []
    try {
        files = await tls_socket.config.getDir(tlsDir, dirOpts)
    } catch (err) {
        if (err.code !== 'ENOENT') throw err
    }
    for (const file of files) {
        on_disk.set(file.path, undefined)
        try {
            r[file.path] = await tls_socket.parse_x509(file.data.toString())
        } catch (err) {
            log.error(`could not read the TLS cert in ${file.path}: ${err.message}`)
        }
    }

    // a newer load finished first, so this one read an older directory
    if (load < dir_load_applied) return certsByHost
    dir_load_applied = load

    log.debug(`found ${Object.keys(r).length} files in config/tls`)
    if (Object.keys(r).length === 0) {
        remove_dir_hosts(new Map(), on_disk)
        return
    }

    const s = {} // certs by name (CN)

    for (const fp in r) {
        if (r[fp].expire && r[fp].expire < new Date()) {
            log.error(`${fp} expired on ${r[fp].expire}`)
        }

        // a file with a key and no cert, get name from file
        const names = (r[fp].names ?? [path.parse(fp).name]).map((name) => name.replace(/^_/, '*')) // windows
        if (r[fp].chain) on_disk.set(fp, names)

        for (const name of names) {
            if (s[name] === undefined) s[name] = {}
            if (!s[name].key && r[fp].keys) {
                s[name].key = r[fp].keys[0]
                s[name].key_file = fp
            }
            if (!s[name].cert && r[fp].chain) {
                s[name].cert = r[fp].chain.join('\n')
                s[name].file = fp
            }
        }
    }

    const built = new Map()
    for (const cn in s) {
        if (!s[cn].cert || !s[cn].key) continue

        const loaded = dir_hosts.has(cn) && { ...certsByHost[cn] }
        tls_socket.applySocketOpts(cn) // from tls.ini
        certsByHost.set([cn, 'cert'], Buffer.from(s[cn].cert))
        certsByHost.set([cn, 'key'], Buffer.from(s[cn].key))
        certsByHost.set([cn, 'dhparam'], certsByHost['*'].dhparam, true)

        // all opts are applied, generate TLS context
        try {
            assert_key_matches(certsByHost.get([cn]))
            ctxByHost[cn] = createSecureContext(certsByHost.get([cn]))
            built.set(cn, { cert: s[cn].file, key: s[cn].key_file })
            // in use as a key file, so it isn't a bundle that lost its cert
            if (!r[s[cn].key_file].chain) on_disk.set(s[cn].key_file, [])
        } catch (err) {
            log.error(`CN '${cn}' loading got: ${err.message}`)
            if (loaded) {
                certsByHost[cn] = loaded
            } else {
                delete ctxByHost[cn]
                delete certsByHost[cn]
            }
        }
    }

    remove_dir_hosts(built, on_disk)

    log.info(`found ${built.size} TLS certs in config/tls`)

    return certsByHost // used only by tests
}

tls_socket.getSocketOpts = async (name) => {
    // startup time, load the config/tls dir
    if (!certsByHost['*']) tls_socket.load_tls_ini()

    try {
        await tls_socket.get_certs_dir('tls')
    } catch (err) {
        if (err.code !== 'ENOENT') {
            log.error(err.message)
        }
    }

    return { ...(certsByHost[name] || certsByHost['*']) }
}

function pipe(cleartext, socket) {
    cleartext.socket = socket

    function onError() {}

    function onClose() {
        socket.removeListener('error', onError)
        socket.removeListener('close', onClose)
    }

    socket.on('error', onError)
    socket.on('close', onClose)
}

/**
 * @returns {Promise<boolean>} false on a worker, which leaves generating it to the
 *   master and gets no default TLS context until then
 */
let dhparams_pending = null

// a reload while openssl runs must not start a second openssl writing the same file
tls_socket.ensureDhparams = () => {
    dhparams_pending ??= generate_dhparams().finally(() => (dhparams_pending = null))
    return dhparams_pending
}

async function generate_dhparams() {
    if (certsByHost['*'].dhparam) return true

    if (cluster.isWorker) return false

    const filePath = tls_socket.cfg.main.dhparam || 'dhparams.pem'
    const fpResolved = path.resolve(tls_socket.config.root_path, filePath)

    log.info(`Generating a 2048 bit dhparams file at ${fpResolved}`)

    const o = spawn('openssl', ['dhparam', '-out', fpResolved, '2048'], { timeout: 30000 })
    o.stdout.on('data', (data) => {
        // normally empty output
        log.debug(data)
    })

    o.stderr.on('data', () => {
        // this is the status gibberish `openssl dhparam` spews as it works
    })

    // 'error' alone fires when openssl can't be run, e.g. it isn't installed
    const failure = await new Promise((resolve) => {
        o.on('error', (err) => resolve(err.message))
        o.once('close', (code, signal) => {
            if (signal) resolve(`openssl killed by ${signal}`)
            else resolve(code === 0 ? null : `openssl exited with ${code}`)
        })
    })
    if (failure) {
        // the context still loads, without dhparams
        log.error(`Generating dhparams failed: ${failure}`)
        return true
    }

    log.info(`Saved to ${fpResolved}`)
    certsByHost.set('*.dhparam', tls_socket.config.get(filePath, 'binary'))
    return true
}

tls_socket.addOCSP = (server) => {
    if (!ocsp) {
        log.debug(`addOCSP: 'ocsp' not available`)
        return
    }

    if (server.listenerCount('OCSPRequest') > 0) {
        log.debug('OCSPRequest already listening')
        return
    }

    log.debug('adding OCSPRequest listener')
    server.on('OCSPRequest', (cert, issuer, ocr_cb) => {
        log.debug(`OCSPRequest: ${cert}`)
        ocspStaple(cert, issuer).then((response) => ocr_cb(null, response), ocr_cb)
    })
}

async function ocspStaple(cert, issuer) {
    let url
    try {
        url = ocsp.getOCSPURI(cert)
    } catch (err) {
        // most certificates no longer carry an OCSP URL: nothing to staple
        if (err.code === 'ERR_AIA_NOT_FOUND') return
        throw err
    }
    log.debug(`OCSP Request, URI: ${url}`)

    const req = ocsp.request.generate(cert, issuer)
    const cached = await ocspCache.probe(req.id)
    if (cached) {
        log.debug(`OCSP cache: ${util.inspect(cached)}`)
        return cached.response
    }

    log.debug(`OCSP req:${util.inspect(req)}`)
    return ocspCache.request(req.id, { url, ocsp: req.data })
}

tls_socket.certsByHost = certsByHost
tls_socket.ocsp = ocsp

// STARTTLS policy toward an upstream. AUTH credentials go out only on an
// encrypted session, except under `none` (the operator declared a plaintext link).
tls_socket.tls_modes = ['none', 'opportunistic', 'required', 'verified']

// `tls=` wins over the legacy `enable_tls` boolean (remove in Haraka 4.0)
tls_socket.get_tls_mode = (section, fallback) => {
    if (section?.tls !== undefined) {
        const mode = String(section.tls).toLowerCase()
        if (tls_socket.tls_modes.includes(mode)) return mode
        log.warn(`invalid tls=${section.tls}, using ${fallback}`)
        return fallback
    }
    if (section?.enable_tls !== undefined) return section.enable_tls ? 'opportunistic' : 'none'
    return fallback
}

tls_socket.is_tls_mandatory = (mode) => mode === 'required' || mode === 'verified'

tls_socket.stricter_tls_mode = (a, b) => (tls_socket.tls_modes.indexOf(a) >= tls_socket.tls_modes.indexOf(b) ? a : b)

tls_socket.get_rejectUnauthorized = (rejectUnauthorized, port, port_list) => {
    // console.log(`rejectUnauthorized: ${rejectUnauthorized}, port ${port}, list: ${port_list}`)

    if (rejectUnauthorized) return true

    return !!port_list.includes(port)
}

function createServer(cb) {
    const server = net.createServer((cryptoSocket) => {
        const socket = new pluggableStream(cryptoSocket)

        tls_socket.addOCSP(server)

        socket.upgrade = (cb2) => {
            if (socket.refuseUpgrade()) return
            log.debug('Upgrading to TLS')

            let secureContext
            try {
                // ctxByHost['*'] is unset until key, cert and dhparams load
                secureContext = ctxByHost['*'] ?? createSecureContext(certsByHost['*'])
            } catch (err) {
                // before socket.clean(), so the outer socket relays the error and the close
                return cryptoSocket.destroy(err)
            }

            socket.clean()

            cryptoSocket.removeAllListeners('data')

            const options = { ...certsByHost['*'], secureContext }
            options.server = server // TLSSocket needs server for SNI to work

            options.rejectUnauthorized = tls_socket.get_rejectUnauthorized(
                options.rejectUnauthorized,
                cryptoSocket.localPort,
                tls_socket.cfg.main.requireAuthorized,
            )

            const cleartext = new tls.TLSSocket(cryptoSocket, options)

            pipe(cleartext, cryptoSocket)

            cleartext
                .on('error', (exception) => {
                    exception.source = 'tls'
                    socket.emit('error', exception)
                })
                .on('secure', () => {
                    log.debug('TLS secured.')
                    socket.emit('secure')
                    const cipher = cleartext.getCipher()
                    if (!cipher) return cleartext.destroy()
                    cipher.version = cleartext.getProtocol()
                    if (cb2)
                        cb2(cleartext.authorized, cleartext.authorizationError, cleartext.getPeerCertificate(), cipher)
                })

            socket.cleartext = cleartext

            if (socket._timeout) {
                cleartext.setTimeout(socket._timeout)
            }

            cleartext.setKeepAlive(socket._keepalive)

            socket.attach(socket.cleartext)
        }

        cb(socket)
    })

    return server
}

// Options that stay out of the SecureContext (socket-level net/tls options and Haraka's
// own). Every other option keys the cache, so an unlisted option only costs a miss.
const clientSocketOptions = new Set([
    ...TLSSocketOptions,
    'checkServerIdentity',
    'enableTrace',
    'force_tls_hosts',
    'highWaterMark',
    'host',
    'minDHSize',
    'no_tls_hosts',
    'path',
    'port',
    'pskCallback',
    'servername',
    'socket',
    'timeout',
])
const clientContexts = []
const maxClientContexts = 16

tls_socket.clientSecureContext = (options) => {
    const entries = Object.entries(options)
        .filter(([name]) => !clientSocketOptions.has(name))
        .sort(([a], [b]) => (a < b ? -1 : 1))

    const i = clientContexts.findIndex(
        (c) =>
            c.entries.length === entries.length &&
            c.entries.every(([name, value], j) => name === entries[j][0] && Object.is(value, entries[j][1])),
    )
    if (i !== -1) {
        const [hit] = clientContexts.splice(i, 1)
        clientContexts.unshift(hit)
        return hit.context
    }

    const context = tls.createSecureContext(options)
    clientContexts.unshift({ entries, context })
    if (clientContexts.length > maxClientContexts) clientContexts.pop()
    return context
}

function getCertFor(host) {
    if (host && Object.hasOwn(certsByHost, host)) return certsByHost[host]
    return certsByHost['*'] // the default TLS cert
}

function connect(conn_options = {}) {
    // called by outbound/client_pool, smtp_client, plugins/spamassassin,avg,clamd,
    // plugins/auth/auth_proxy

    const cryptoSocket = net.connect(conn_options)
    // before pluggableStream's listener, whose line processor can call upgrade()
    let received = Buffer.alloc(0)
    let lines_read = 0
    cryptoSocket.on('data', (data) => {
        received = data
        lines_read = 0
    })
    const socket = new pluggableStream(cryptoSocket)
    socket.on('line', () => lines_read++)

    function has_unread_plaintext() {
        if (received.length && received.at(-1) !== 0x0a) return true
        // a caller that parses 'data' itself emits no lines
        return lines_read > 0 && received.filter((byte) => byte === 0x0a).length > lines_read
    }

    socket.upgrade = (options, cb2) => {
        if (socket.refuseUpgrade()) return
        // RFC 3207 §4.2: it would be taken for, or joined to, a reply sent over TLS.
        // Not marked source 'tls', which outbound answers by retrying without TLS.
        if (has_unread_plaintext()) {
            socket.removeAllListeners('line') // the unread lines answer nothing
            return cryptoSocket.destroy(new Error('plaintext after the reply to STARTTLS'))
        }
        const { rejectUnauthorized } = options
        if (tls_socket.tls_valid) {
            const host = conn_options.host
            if (tls_socket.cfg === undefined) tls_socket.load_tls_ini()
            const { main, mutual_auth_hosts, mutual_auth_hosts_exclude } = tls_socket.cfg
            // outbound connects to an IP, the servername is the MX hostname it looked up
            const names = [options.servername, host].filter(Boolean).map((name) => name.toLowerCase())
            const find_host = (hosts) => {
                const keys = Object.keys(hosts)
                return names.map((name) => keys.find((key) => key.toLowerCase() === name)).find(Boolean)
            }
            const mutual_host = find_host(mutual_auth_hosts)
            if (mutual_host) {
                // a host without a value gets the default cert
                options = { ...options, ...getCertFor(mutual_auth_hosts[mutual_host]) }
            } else if (find_host(mutual_auth_hosts_exclude)) {
                // send no client cert
            } else if (main.mutual_tls) {
                options = { ...options, ...getCertFor(host) }
            }
            // A cert entry carries tls.ini's server-side rejectUnauthorized
            // (whether to require client certs). Whether to verify the server
            // stays the caller's choice, or Node's default (verify).
            if (rejectUnauthorized === undefined) delete options.rejectUnauthorized
            else options.rejectUnauthorized = rejectUnauthorized
        }

        let secureContext
        try {
            secureContext = options.secureContext ?? tls_socket.clientSecureContext(options)
        } catch (err) {
            // our TLS config is broken, not the remote's handshake
            err.source = 'tls_config'
            return cryptoSocket.destroy(err)
        }

        socket.clean()
        cryptoSocket.removeAllListeners('data')
        options.socket = cryptoSocket

        const cleartext = tls.connect({ ...options, secureContext })

        pipe(cleartext, cryptoSocket)

        // source 'tls' marks a failed handshake, which outbound's TLS NO-GO acts on. A TLS 1.3
        // server rejects a handshake (e.g. a missing client cert) after secureConnect, and it
        // closes with our EHLO unread, so its RST can discard the alert: until data arrives,
        // any TLS 1.3 error counts. TLS 1.2 is done at secureConnect; only a TLS-layer error does.
        let phase = 'handshake'
        const failed_handshake = (err) => {
            if (phase === 'handshake' || phase === 'TLSv1.3') return true
            return phase === 'secured' && err.code?.startsWith('ERR_SSL_')
        }
        cleartext.on('error', (err) => {
            if (failed_handshake(err)) err.source = 'tls'
            socket.emit('error', err)
        })

        cleartext.once('secureConnect', () => {
            phase = cleartext.getProtocol() === 'TLSv1.3' ? 'TLSv1.3' : 'secured'
            log.debug('client TLS secured.')
            const cipher = cleartext.getCipher()
            if (!cipher) return cleartext.destroy()
            cipher.version = cleartext.getProtocol()
            if (cb2) cb2(cleartext.authorized, cleartext.authorizationError, cleartext.getPeerCertificate(), cipher)
        })

        socket.cleartext = cleartext

        if (socket._timeout) {
            cleartext.setTimeout(socket._timeout)
        }

        cleartext.setKeepAlive(socket._keepalive)

        socket.attach(socket.cleartext)
        cleartext.once('data', () => (phase = 'proven'))

        log.debug('client TLS upgrade in progress, awaiting secured.')
    }

    return socket
}

tls_socket.connect = connect
tls_socket.createConnection = connect
tls_socket.Server = createServer
tls_socket.createServer = createServer

export default tls_socket
export { tls_socket as 'module.exports' }
