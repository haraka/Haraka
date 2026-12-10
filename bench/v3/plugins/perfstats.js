'use strict'
// Benchmark-only plugin: samples CPU, memory and event-loop delay once a second
// and appends one JSON line per sample to $PERFSTATS_DIR/stats-<pid>.jsonl.
const fs = require('node:fs')
const path = require('node:path')
const { monitorEventLoopDelay } = require('node:perf_hooks')

exports.register = function () {
  this.register_hook('init_master', 'start')
  this.register_hook('init_child', 'start')
  this.register_hook('queue_ok', 'count')
  this.register_hook('connect', 'count_conn')
}

let msgs = 0
let conns = 0
let started = false
exports.count = function (next) {
  msgs++
  next()
}
exports.count_conn = function (next) {
  conns++
  next()
}

exports.start = function (next, server) {
  if (started) return next()
  const cluster = require('node:cluster')
  if (cluster.isPrimary && server.cluster) return next() // master in cluster mode: workers do the work
  started = true
  const dir = process.env.PERFSTATS_DIR || '/tmp'
  const file = path.join(dir, `stats-${process.pid}.jsonl`)
  const h = monitorEventLoopDelay({ resolution: 10 })
  h.enable()
  let last = process.cpuUsage()
  let lastT = process.hrtime.bigint()
  setInterval(() => {
    const cpu = process.cpuUsage(last)
    const now = process.hrtime.bigint()
    const m = process.memoryUsage()
    const rec = {
      t: Date.now(),
      pid: process.pid,
      wall_ms: Number(now - lastT) / 1e6,
      user_ms: cpu.user / 1000,
      sys_ms: cpu.system / 1000,
      rss: m.rss,
      heap: m.heapUsed,
      ext: m.external,
      ab: m.arrayBuffers,
      eld_p50_ms: h.percentile(50) / 1e6,
      eld_p99_ms: h.percentile(99) / 1e6,
      eld_max_ms: h.max / 1e6,
      msgs,
      conns,
    }
    last = process.cpuUsage()
    lastT = now
    h.reset()
    fs.appendFileSync(file, JSON.stringify(rec) + '\n')
  }, 1000).unref()
  next()
}
