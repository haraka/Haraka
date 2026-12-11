#!/usr/bin/env node

import module from 'node:module'
import path from 'node:path'

if (!process.env.HARAKA) {
    console.warn('WARNING: Not running installed Haraka - command line arguments ignored')
}

// set before config and server load, so these are imported below
process.env.HARAKA = process.env.HARAKA || path.resolve('.')
const node_modules = path.join(process.env.HARAKA, 'node_modules')
process.env.NODE_PATH = process.env.NODE_PATH
    ? `${process.env.NODE_PATH}${path.delimiter}${node_modules}`
    : node_modules
// plugins are loaded with require(), which reads NODE_PATH only at startup
module._initPaths()

const utils = await import('@haraka/utils')
const { default: logger } = await import('./logger.js')
const { default: server } = await import('./server.js')

const version = utils.getVersion(import.meta.dirname)

process.on('uncaughtException', (err) => {
    logger.crit('Caught exception:', err)
    logger.dump_and_exit(1)
})

let shutting_down = false
const signals = ['SIGINT']

if (process.pid === 1) signals.push('SIGTERM')

for (const sig of signals) {
    process.on(sig, () => {
        if (shutting_down) return process.exit(1)
        shutting_down = true
        const [, filename] = process.argv
        process.title = path.basename(filename, '.js')

        logger.notice(`${sig} received`)
        logger.dump_and_exit(() => {
            if (server.cluster?.isMaster) {
                server.performShutdown()
            } else if (!server.cluster) {
                server.performShutdown()
            }
        })
    })
}

process.on('SIGHUP', () => {
    logger.notice('Flushing the temp fail queue')
    server.flushQueue()
})

process.on('SIGUSR2', () => {
    if (!server.cluster) {
        logger.notice('SIGUSR2 received, ignored: graceful restart requires smtp.ini nodes')
        return
    }
    // workers ignore it, a SIGUSR2 sent to the whole process group would otherwise kill them
    if (!server.cluster.isMaster) return
    logger.notice('SIGUSR2 received, restarting workers gracefully')
    server.gracefulRestart()
})

process.on('exit', () => {
    if (shutting_down) return
    const [, filename] = process.argv
    process.title = path.basename(filename, '.js')

    logger.notice('Shutting down')
    logger.dump_logs()
})

logger.log('NOTICE', `Starting up Haraka version ${version}`)

server.createServer()
