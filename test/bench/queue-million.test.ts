import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'
import { main, type Report } from '../../bench/queue/million.ts'

const CLI = path.join(import.meta.dirname, '..', '..', 'bench', 'queue', 'million.ts')

describe('million-message queue benchmark', () => {
  it('fills the SQLite queue, measures it in a fresh process and checks the budgets', async () => {
    const report = (await main(['--items', '300', '--domains', '7', '--per-message', '50', '--leases', '12'])) as Report
    assert.equal(report.preload.items, 300)
    assert.equal(report.measured.items, 300)
    assert.equal(report.measured.destinations, 7)
    // the 43 items of the first domain made ready; 12 leased and completed (a lease takes up to 10)
    assert.equal(report.measured.retryNow.items, 43)
    assert.equal(report.measured.leaseMs.n, 20)
    assert.ok(report.measured.rssMb > 0 && report.diskMb >= 0)
    assert.equal(typeof report.withinBudget, 'boolean')
  })

  it('fills the Postgres queue in its own container and drops the schema afterwards', async () => {
    const report = (await main([
      '--store',
      'postgres',
      '--items',
      '120',
      '--domains',
      '4',
      '--per-message',
      '40',
      '--leases',
      '5',
    ])) as Report
    assert.equal(report.store, 'postgres')
    assert.equal(report.measured.items, 120)
    assert.equal(report.measured.destinations, 4)
    assert.equal(report.measured.retryNow.items, 30)
    assert.ok(report.diskMb >= 0)
  })

  it('stops leasing when the destination runs dry, and runs as a command', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      CLI,
      '--items',
      '5',
      '--domains',
      '5',
      '--leases',
      '100',
    ])
    const report = JSON.parse(stdout) as Report
    assert.equal(report.measured.leaseMs.n, 1)
  })
})
