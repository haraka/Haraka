import fs from 'node:fs'
import os from 'node:os'

const tempDir = os.tmpdir()

export function hook_queue(next, connection) {
    const txn = connection?.transaction
    if (!txn) return next()

    const file_path = `${tempDir}/mail_${txn.uuid}.eml`
    const ws = fs.createWriteStream(file_path)
    connection.logdebug(this, `Saving to ${file_path}`)
    ws.once('close', () => next(OK))
    connection.transaction.message_stream.pipe(ws)
}
