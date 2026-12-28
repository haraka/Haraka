/*
 ** delay_deny
 **
 ** This plugin delays all pre-DATA 'deny' results until the recipients are sent
 ** and all post-DATA commands until all hook_data_post plugins have run.
 ** This allows relays and authenticated users to bypass pre-DATA rejections.
 */

// hook_deny params => which RCPT of the transaction they refuse
const denied_rcpts = new WeakMap()

// transaction => the last RCPT that hook_rcpt_ok ran for
const checked_rcpts = new WeakMap()

// connection.js counts each RCPT as it answers it. The recipient itself can't identify
// the RCPT: an alias plugin may replace it between the rcpt and rcpt_ok hooks.
function rcpts_answered({ rcpt_count }) {
    return rcpt_count.accept + rcpt_count.tempfail + rcpt_count.reject
}

export function hook_deny(next, connection, params) {
    /* params
     ** [0] = plugin return value (DENY or DENYSOFT)
     ** [1] = plugin return message
     */

    const pi_name = params[2]
    const pi_function = params[3]
    // var pi_params   = params[4];
    const pi_hook = params[5]

    const { transaction } = connection

    // Don't delay ourselves...
    if (pi_name == 'delay_deny') return next()

    // Overriding these would accept a recipient that smtp_forward can't deliver to in this
    // transaction, or that the backend of smtp_proxy refused and will never get.
    if (['queue/smtp_forward', 'queue/smtp_proxy'].includes(pi_name) && pi_hook === 'rcpt_ok') return next()

    // Too late to delay: hook_rcpt_ok won't run again for this recipient
    if (pi_hook === 'rcpt_ok' && !connection.relaying && transaction) {
        if (checked_rcpts.get(transaction) === rcpts_answered(transaction)) return next()
    }

    // Load config
    const cfg = this.config.get('delay_deny.ini')
    let skip
    let included
    if (cfg.main.included_plugins) {
        included = cfg.main.included_plugins.split(/[;, ]+/)
    } else if (cfg.main.excluded_plugins) {
        skip = cfg.main.excluded_plugins.split(/[;, ]+/)
    }

    // 'included' mode: only delay deny plugins in the included list
    if (included?.length) {
        if (
            !included.includes(pi_name) &&
            !included.includes(`${pi_name}:${pi_hook}`) &&
            !included.includes(`${pi_name}:${pi_hook}:${pi_function}`)
        ) {
            return next()
        }
    } else if (skip?.length) {
        // 'excluded' mode: delay deny everything except in skip list
        // Skip by <plugin name>
        if (skip.includes(pi_name)) {
            connection.logdebug(this, `not delaying excluded plugin: ${pi_name}`)
            return next()
        }
        // Skip by <plugin name>:<hook>
        if (skip.includes(`${pi_name}:${pi_hook}`)) {
            connection.logdebug(this, `not delaying excluded hook: ${pi_hook} in plugin: ${pi_name}`)
            return next()
        }
        // Skip by <plugin name>:<hook>:<function name>
        if (skip.includes(`${pi_name}:${pi_hook}:${pi_function}`)) {
            connection.logdebug(
                this,
                `not delaying excluded function: ${pi_function} on hook: ${pi_hook} in plugin: ${pi_name}`,
            )
            return next()
        }
    }

    switch (pi_hook) {
        // Pre-DATA connection delays
        case 'lookup_rdns':
        case 'connect':
        case 'ehlo':
        case 'helo':
            if (!connection.notes.delay_deny_pre) {
                connection.notes.delay_deny_pre = []
            }
            connection.notes.delay_deny_pre.push(params)
            if (!connection.notes.delay_deny_pre_fail) {
                connection.notes.delay_deny_pre_fail = {}
            }
            connection.notes.delay_deny_pre_fail[pi_name] = 1
            return next(OK)
        // Pre-DATA transaction delays
        case 'mail':
        case 'rcpt':
        case 'rcpt_ok':
            if (!transaction.notes.delay_deny_pre) {
                transaction.notes.delay_deny_pre = []
            }
            transaction.notes.delay_deny_pre.push(params)
            if (!transaction.notes.delay_deny_pre_fail) {
                transaction.notes.delay_deny_pre_fail = {}
            }
            transaction.notes.delay_deny_pre_fail[pi_name] = 1
            if (pi_hook !== 'mail') denied_rcpts.set(params, rcpts_answered(transaction))
            return next(OK)
        // Post-DATA delays
        case 'data':
        case 'data_post':
        // fall through
        default:
            // No delays
            next()
    }
}

export function hook_rcpt_ok(next, connection) {
    const transaction = connection?.transaction
    if (!transaction) return next()
    checked_rcpts.set(transaction, rcpts_answered(transaction))

    // Bypass all pre-DATA deny for AUTH/RELAY
    if (connection.relaying) {
        connection.loginfo(this, 'bypassing all pre-DATA deny: AUTH/RELAY')
        return next()
    }

    // Apply any delayed rejections
    // Check connection level pre-DATA rejections first
    if (connection.notes?.delay_deny_pre) {
        for (const params of connection.notes.delay_deny_pre) {
            return next(params[0], params[1])
        }
    }

    // Then check transaction level pre-DATA
    if (transaction.notes?.delay_deny_pre) {
        // rcpt_ok runs only for recipients that a plugin accepted, so rejections of
        // earlier recipients can still be here
        const answered = rcpts_answered(transaction)
        const rejection = transaction.notes.delay_deny_pre.find(
            (params) => params[5] === 'mail' || denied_rcpts.get(params) === answered,
        )
        transaction.notes.delay_deny_pre = transaction.notes.delay_deny_pre.filter((params) => params[5] === 'mail')
        if (rejection) return next(rejection[0], rejection[1])
    }
    next()
}

export const hook_data = (next, connection) => {
    const transaction = connection?.transaction
    if (!transaction) return next()

    // Without relaying, hook_rcpt_ok applied every rejection, so these refused some other recipient
    if (!connection.relaying) return next()

    // Add a header showing all pre-DATA rejections
    const fails = []
    if (connection.notes?.delay_deny_pre_fail) {
        fails.push(...Object.keys(connection.notes.delay_deny_pre_fail))
    }
    if (transaction.notes?.delay_deny_pre_fail) {
        fails.push(...Object.keys(transaction.notes.delay_deny_pre_fail))
    }
    if (fails.length) transaction.add_header('X-Haraka-Fail-Pre', fails.join(' '))

    next()
}
