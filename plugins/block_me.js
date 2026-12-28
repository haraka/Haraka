// Plugin which registers mail received to a certain address
// and extracts a From: address from the mail and puts that address
// in the mail_from.blocklist file. You need to be running the
// mail_from.blocklist plugin for this to work fully.

import fs from 'node:fs'
import path from 'node:path'
import * as utils from '@haraka/utils'

export const hook_data = (next, connection) => {
    // enable mail body parsing
    connection.transaction.parse_body = true
    next()
}

export function hook_data_post(next, connection) {
    if (!connection?.relaying || !connection?.transaction) return next()

    const recip = (this.config.get('block_me.recipient') || '').toLowerCase()
    const senders = this.config.get('block_me.senders', 'list')

    // Make sure only 1 recipient
    if (connection.transaction.rcpt_to.length != 1) {
        return next()
    }

    // Check recipient is the right one
    if (connection.transaction.rcpt_to[0].address.toLowerCase() != recip) {
        return next()
    }

    // Check sender is in list
    const sender = connection.transaction.mail_from.address
    if (!utils.in_array(sender, senders)) {
        return next(DENY, `You are not allowed to block mail, ${sender}`)
    }

    // Now extract the "From" from the body...
    const to_block = extract_from_line(connection.transaction.body)
    if (!to_block) {
        connection.logerror(this, 'No sender found in email')
        return next()
    }

    connection.loginfo(this, `Blocking new sender: ${to_block}`)

    connection.transaction.notes.block_me = 1

    // add to mail_from.blocklist, in the same config dir the plugin reads from
    const blocklist = path.join(this.config.root_path, 'mail_from.blocklist')
    fs.open(blocklist, 'a', (err, fd) => {
        if (err) {
            connection.logerror(this, `Unable to append to mail_from.blocklist: ${err}`)
            return
        }
        fs.write(fd, `${to_block}\n`, null, 'UTF-8', () => {
            fs.close(fd)
        })
    })

    next()
}

export const hook_queue = (next, connection) => {
    if (connection.transaction.notes.block_me) {
        // pretend we queued this mail
        return next(OK)
    }

    next()
}

// hook_data_post requires relaying, and relayed mail is queued by this hook
export { hook_queue as hook_queue_outbound }

// Example: From: 	Site Tucano Gold <contato@tucanogold.com.br>
function extract_from_line(body) {
    const matches = body.bodytext.match(/\bFrom:[^<\n]*<([^>\n]*)>/)
    if (matches) {
        return matches[1]
    }

    for (let i = 0, l = body.children.length; i < l; i++) {
        const from = extract_from_line(body.children[i])
        if (from) {
            return from
        }
    }

    return null
}
