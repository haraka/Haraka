import child_process from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

import { Address } from '@haraka/email-address'
import config from '@haraka/config'
import * as utils from '@haraka/utils'

import logger from '../logger.js'
const TimerQueue = utils.TimerQueue
import HMailItem from './hmail.js'
import obc from './config.js'
import _qfile from './qfile.js'
import obtls from './tls.js'

const queuelib = {}

class Queue {
    constructor(worker) {
        this.worker = worker
        this.tasks = []
        this.active = new Set()
        this.running = 0
        this._scheduled = false
    }

    push(task) {
        this.tasks.push(task)
        this._schedule()
    }

    length() {
        return this.tasks.length + this.running
    }

    _schedule() {
        if (this._scheduled) return
        this._scheduled = true
        setImmediate(() => {
            this._scheduled = false
            this._process()
        })
    }

    _process() {
        while (this.running < obc.cfg.concurrency_max && this.tasks.length > 0) {
            this.running++
            const task = this.tasks.shift()
            this.active.add(task)

            this.worker(task)
                .catch((err) => {
                    logger.error(queuelib, `Queue worker error: ${err}`)
                })
                .finally(() => {
                    this.active.delete(task)
                    this.running--
                    this._schedule()
                })
        }
    }
}

queuelib.name = 'outbound/queue'

if (config.get('queue_dir')) {
    queuelib.queue_dir = path.resolve(config.get('queue_dir'))
} else if (process.env.HARAKA) {
    queuelib.queue_dir = path.resolve(process.env.HARAKA, 'queue')
} else {
    queuelib.queue_dir = path.resolve('test', 'test-queue')
}

const load_queue = new Queue(async (file) => {
    const hmail = new HMailItem(file, path.join(queuelib.queue_dir, file))
    await new Promise((resolve, reject) => {
        const onReady = () => {
            hmail.off('error', onError)
            resolve()
        }
        const onError = (err) => {
            hmail.off('ready', onReady)
            reject(err)
        }
        hmail.once('ready', onReady)
        hmail.once('error', onError)
        hmail.once('unreadable', onError)
    })
    // an item that failed to load would hold a delivery slot forever
    queuelib._add_hmail(hmail)
})

let in_progress = 0
let obtls_ready = null

const delivery_queue = (queuelib.delivery_queue = new Queue(async (hmail) => {
    in_progress++
    await new Promise((resolve) => {
        hmail.next_cb = () => {
            in_progress--
            resolve()
        }
        if (!obtls_ready && obtls.cfg) {
            hmail.send()
        } else {
            // every message waits for the same init, so none checks TLS NO-GO before Redis is up
            obtls_ready ??= obtls.init().finally(() => (obtls_ready = null))
            obtls_ready.then(
                () => hmail.send(),
                (err) => {
                    logger.error(hmail, `outbound TLS init failed: ${err.message}`)
                    hmail.temp_fail(`outbound TLS init failed: ${err.message}`)
                },
            )
        }
    })
}))

const temp_fail_queue = (queuelib.temp_fail_queue = new TimerQueue(1000, { logger }))

let queue_count = 0

queuelib.get_stats = () => `${in_progress}/${queuelib.delivery_queue.length()}/${queuelib.temp_fail_queue.length()}`

queuelib.list_queue = async () => {
    return queuelib._load_cur_queue(null, queuelib._list_file)
}

queuelib._stat_file = async () => {
    queue_count++
}

queuelib.stat_queue = async () => {
    queue_count = 0
    await queuelib._load_cur_queue(null, queuelib._stat_file)
    return queuelib.stats()
}

queuelib.init_queue = async (pid) => {
    // Initialise and load queue
    // This function is called first when not running under cluster,
    await queuelib.ensure_queue_dir()
    await queuelib.delete_dot_files(pid)

    await queuelib._load_cur_queue(pid, queuelib._add_file)
    logger.info(queuelib, `[pid: ${pid}] ${delivery_queue.length()} files in my delivery queue`)
    logger.info(queuelib, `[pid: ${pid}] ${load_queue.length()} files in my load queue`)
    logger.info(queuelib, `[pid: ${pid}] ${temp_fail_queue.length()} files in my temp fail queue`)
}

queuelib._load_cur_queue = async (pid, iteratee) => {
    logger.info(queuelib, 'Loading outbound queue from ', queuelib.queue_dir)
    let files
    try {
        files = await fs.readdir(queuelib.queue_dir)
    } catch (err) {
        logger.error(queuelib, `Failed to load queue directory (${queuelib.queue_dir}): ${err}`)
        throw err
    }

    queuelib.cur_time = new Date() // set once so we're not calling it a lot

    return await queuelib.load_queue_files(pid, files, iteratee)
}

queuelib.read_parts = (file) => {
    if (file.startsWith(_qfile.platformDOT)) {
        logger.warn(queuelib, `'Skipping' dot-file in queue folder: ${file}`)
        return false
    }

    if (file.startsWith('error.')) {
        logger.warn(queuelib, `'Skipping' error file in queue folder: ${file}`)
        return false
    }

    const parts = _qfile.parts(file)
    if (!parts) {
        logger.error(queuelib, `Unrecognized file in queue folder: ${file}`)
        return false
    }

    return parts
}

queuelib.rename_to_actual_pid = async (file, parts) => {
    // maintain some original details for the rename
    const new_filename = _qfile.name({
        arrival: parts.arrival,
        uid: parts.uid,
        next_attempt: parts.next_attempt,
        attempts: parts.attempts,
    })

    try {
        await fs.rename(path.join(queuelib.queue_dir, file), path.join(queuelib.queue_dir, new_filename))
        return new_filename
    } catch (err) {
        throw new Error(`Unable to rename queue file: ${file} to ${new_filename}`, {
            cause: err,
        })
    }
}

queuelib._add_file = async (file) => {
    const parts = _qfile.parts(file)

    if (parts.next_attempt <= queuelib.cur_time) {
        logger.debug(queuelib, `File ${file} needs processing now`)
        load_queue.push(file)
    } else {
        logger.debug(queuelib, `File ${file} needs processing later: ${parts.next_attempt - queuelib.cur_time}ms`)
        temp_fail_queue.add(file, parts.next_attempt - queuelib.cur_time, () => {
            load_queue.push(file)
        })
    }
    return file
}

queuelib.load_queue_files = async (pid, input_files, iteratee) => {
    const searchPid = parseInt(pid)

    let stat_renamed = 0
    let stat_loaded = 0

    if (searchPid) {
        logger.info(queuelib, `Grabbing queue files for pid: ${pid}`)
    } else {
        logger.info(queuelib, 'Loading the queue...')
    }

    const results = await Promise.all(
        input_files.map(async (file) => {
            const parts = queuelib.read_parts(file)
            if (!parts) return null

            if (!searchPid) {
                stat_loaded++
                return file
            }

            if (parts.pid !== searchPid) return null

            try {
                const renamed_file = await queuelib.rename_to_actual_pid(file, parts)
                stat_renamed++
                stat_loaded++
                return renamed_file
            } catch (error) {
                logger.error(queuelib, `${error.message}`)
                return null
            }
        }),
    )

    if (searchPid) logger.info(queuelib, `[pid: ${pid}] ${stat_renamed} files old PID queue fixed up`)
    logger.debug(queuelib, `[pid: ${pid}] ${stat_loaded} files loaded`)

    const iterateeResults = await Promise.all(results.filter((i) => i).map(async (item) => await iteratee(item)))

    return iterateeResults.filter((result) => result !== null && result !== undefined)
}

queuelib.stats = () => {
    return {
        queue_dir: queuelib.queue_dir,
        queue_count,
    }
}

// position `position`. Loops to handle partial reads.
// Read exactly `length` bytes into `buffer` starting at `offset`, from file
async function readFull(handle, buffer, offset, length, position) {
    let totalRead = 0
    while (totalRead < length) {
        const { bytesRead } = await handle.read(buffer, offset + totalRead, length - totalRead, position + totalRead)
        if (bytesRead === 0) {
            throw new Error(`Unexpected end of file: read ${totalRead} of ${length} bytes`)
        }
        totalRead += bytesRead
    }
}

queuelib._list_file = async (file) => {
    let handle
    try {
        const filePath = path.join(queuelib.queue_dir, file)

        handle = await fs.open(filePath, 'r')

        // Read first 4 bytes to get the todo length
        const buf = Buffer.alloc(4)
        await readFull(handle, buf, 0, 4, 0)
        const todo_len = (buf[0] << 24) + (buf[1] << 16) + (buf[2] << 8) + buf[3]

        const todoBuf = Buffer.alloc(todo_len)
        await readFull(handle, todoBuf, 0, todo_len, 4)

        const todo = todoBuf.toString('utf8')
        const todo_struct = JSON.parse(todo)
        todo_struct.rcpt_to = todo_struct.rcpt_to.map((a) => new Address(a))
        todo_struct.mail_from = new Address(todo_struct.mail_from)
        todo_struct.file = file
        todo_struct.full_path = filePath
        const parts = _qfile.parts(file)
        todo_struct.pid = parts?.pid || null
        return todo_struct
    } catch (err) {
        console.error(`Error reading queue file: ${file}:`, err)
        return null
    } finally {
        if (handle)
            await handle.close().catch((err) => console.error(`Failed to close queue file handle for ${file}:`, err))
    }
}

const is_queued = (file) =>
    load_queue.active.has(file) ||
    load_queue.tasks.includes(file) ||
    [...delivery_queue.active, ...delivery_queue.tasks].some((hmail) => hmail.filename === file)

// A second HMailItem for the file would deliver the message twice, so retry the one we have
function retry_now(file) {
    const { queue } = temp_fail_queue
    const i = queue.findIndex((timer) => timer.id === file)
    if (i === -1) return false
    queue.splice(i, 1)[0].cb()
    return true
}

queuelib.flush_queue = async (domain, pid) => {
    if (domain) {
        try {
            const qlist = await queuelib.list_queue()
            for (const todo of qlist) {
                if (todo.domain.toLowerCase() !== domain.toLowerCase()) continue
                if (pid && todo.pid !== pid) continue
                if (is_queued(todo.file) || retry_now(todo.file)) continue
                delivery_queue.push(new HMailItem(todo.file, todo.full_path))
            }
        } catch (err) {
            logger.error(queuelib, `Failed to load queue: ${err.message}`)
        }
    } else {
        temp_fail_queue.drain()
    }
}

queuelib.load_pid_queue = async (pid) => {
    logger.info(queuelib, `Loading queue for pid: ${pid}`)
    await queuelib.init_queue(pid)
}

queuelib.ensure_queue_dir = async () => {
    // this code is only run at start-up.
    try {
        await fs.access(queuelib.queue_dir)
        return // directory already exists
    } catch (ignore) {
        // directory doesn't exist, try to create it
    }

    logger.debug(queuelib, `Creating queue directory ${queuelib.queue_dir}`)
    try {
        await fs.mkdir(queuelib.queue_dir, { mode: 493 }) // 493 == 0755
        const cfg = config.get('smtp.ini')
        let uid
        let gid
        if (cfg.user) uid = parseInt(child_process.execSync(`id -u ${cfg.user}`).toString().trim(), 10)
        if (cfg.group) gid = parseInt(child_process.execSync(`id -g ${cfg.group}`).toString().trim(), 10)
        if (uid && gid) {
            await fs.chown(queuelib.queue_dir, uid, gid)
        } else if (uid) {
            await fs.chown(queuelib.queue_dir, uid, -1)
        }
    } catch (err) {
        if (err.code !== 'EEXIST') {
            logger.error(queuelib, `Error creating queue directory: ${err}`)
            throw err
        }
    }
}

queuelib.delete_dot_files = async (pid) => {
    try {
        const files = await fs.readdir(queuelib.queue_dir)
        for (const file of files) {
            if (!file.startsWith(_qfile.platformDOT)) continue
            // given a pid, other workers are running: their dot files are writes in progress
            if (pid && _qfile.parts(file.slice(_qfile.platformDOT.length))?.pid !== parseInt(pid)) continue
            logger.warn(queuelib, `Removing left over dot-file: ${file}`)
            await fs.unlink(path.join(queuelib.queue_dir, file))
        }
    } catch (err) {
        logger.error(queuelib, `Error deleting dot files: ${err}`)
    }
}

queuelib._add_hmail = (hmail) => {
    // Runs when temp_fail_queue timers fire, long after the startup scan set cur_time
    const now = Date.now()
    if (hmail.next_process <= now) {
        delivery_queue.push(hmail)
    } else {
        temp_fail_queue.add(hmail.filename, hmail.next_process - now, () => {
            delivery_queue.push(hmail)
        })
    }
}

queuelib.scan_queue_pids = async () => {
    // Under cluster, this is called first by the master
    await queuelib.ensure_queue_dir()
    await queuelib.delete_dot_files()

    let files
    try {
        files = await fs.readdir(queuelib.queue_dir)
    } catch (err) {
        logger.error(queuelib, `Failed to load queue directory (${queuelib.queue_dir}): ${err}`)
        throw err
    }

    const pids = {}

    for (const file of files) {
        const parts = queuelib.read_parts(file)
        if (parts) pids[parts.pid] = true
    }

    return Object.keys(pids)
}

export default queuelib
export { queuelib as 'module.exports' }
