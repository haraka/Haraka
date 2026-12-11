import prof from 'v8-profiler'

export const hook_connect_init = (next, conn) => {
    prof.startProfiling(`Connection from: ${conn.remote.ip}`)
    next()
}

export const hook_disconnect = (next, conn) => {
    prof.stopProfiling(`Connection from: ${conn.remote.ip}`)
    next()
}
