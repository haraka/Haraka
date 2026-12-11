import config from '@haraka/config'
import logger from '../logger.js'
import tls_socket from '../tls_socket.js'

const obc = {}

obc.name = 'outbound/config'

function load_config() {
    const cfg = (obc.cfg = config.get(
        'outbound.ini',
        {
            booleans: ['-disabled', '-always_split', '+enable_tls', '-local_mx_ok'],
        },
        () => {
            load_config()
        },
    ).main)

    if (!cfg.inet_prefer) cfg.inet_prefer = 'default'
    if (!cfg.inet_prefer.match(/^(v4|v6|default)$/)) {
        logger.warn(obc, `inet_prefer is set to an invalid value: ${cfg.inet_prefer}`)
        cfg.inet_prefer = 'default'
    }

    // legacy config file support. Remove in Haraka 4.0
    if (!cfg.disabled && config.get('outbound.disabled')) {
        cfg.disabled = true
    }
    if (!cfg.enable_tls && config.get('outbound.enable_tls')) {
        cfg.enable_tls = true
    }
    cfg.tls = tls_socket.get_tls_mode(cfg, 'opportunistic')
    if (!cfg.temp_fail_intervals) {
        cfg.temp_fail_intervals = config.get('outbound.temp_fail_intervals')
    }
    if (!cfg.maxTempFailures) {
        cfg.maxTempFailures = config.get('outbound.maxTempFailures')
    }
    if (!cfg.concurrency_max) {
        cfg.concurrency_max = config.get('outbound.concurrency_max') || 10000
    }
    if (!cfg.connect_timeout) {
        cfg.connect_timeout = 30
    }
    if (!cfg.received_header) {
        cfg.received_header = config.get('outbound.received_header') || 'Haraka outbound'
    }

    obc.set_temp_fail_intervals()
}

// RFC 5321 §4.5.4.1: give up after 4-5 days. The early retries clear greylisting,
// which commonly wants a second attempt after 5 minutes.
obc.default_temp_fail_intervals = '5m, 10m, 20m, 40m, 1h*2, 2h*2, 4h*4, 6h*16'

// Turn "1m, 5m*2, 1h*3" into [60, 300, 300, 3600, 3600, 3600] seconds; "none" into [].
function parse_intervals(text) {
    const input = text.replace(/\s+/g, '').toLowerCase()
    if (input.length === 0) throw new Error('nothing specified')
    if (input === 'none') return []

    const units = { s: 1, m: 60, h: 3600, d: 86400 }
    const times = []
    for (const [i, element] of input.split(',').entries()) {
        const [span, count = '1', ...extra] = element.split('*')
        if (extra.length) throw new Error(`element ${i}: too many *`)
        const repeat = Number(count)
        if (!Number.isInteger(repeat)) throw new Error(`element ${i}: multiplier is not an integer`)

        const unit = units[span.at(-1)]
        const num = Number(span.slice(0, -1))
        if (span.length < 2 || !unit || isNaN(num)) throw new Error(`element ${i}: invalid time span`)
        if (num * unit < 5) throw new Error(`element ${i}: delay time too small, should be >=5 seconds`)
        for (let j = 0; j < repeat; j++) times.push(num * unit)
    }
    return times
}

obc.set_temp_fail_intervals = function () {
    const { cfg } = this

    if (cfg.temp_fail_intervals) {
        try {
            cfg.temp_fail_intervals = parse_intervals(cfg.temp_fail_intervals)
            return
        } catch (err) {
            logger.error(obc, `temp_fail_intervals syntax error: ${err.message}`)
            logger.warn(obc, `Setting outbound temp_fail_intervals to ${obc.default_temp_fail_intervals}`)
        }
    } else if (cfg.maxTempFailures) {
        // legacy: double the delay from 64 seconds
        cfg.temp_fail_intervals = []
        for (let i = 1; i < cfg.maxTempFailures; i++) {
            cfg.temp_fail_intervals.push(2 ** (i + 5))
        }
        return
    }

    cfg.temp_fail_intervals = parse_intervals(obc.default_temp_fail_intervals)
}

load_config()

export default obc
export { obc as 'module.exports' }
