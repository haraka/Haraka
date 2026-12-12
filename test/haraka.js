import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { start_haraka } from './fixtures/haraka_process.js'

describe(
    'SIGUSR2',
    { skip: process.platform === 'win32' && 'no SIGUSR2 on Windows', timeout: 30000, concurrency: true },
    () => {
        it('replaces the workers, the master keeps running', async (t) => {
            const haraka = await start_haraka(t, { smtp_ini: 'nodes=2\n' })
            await haraka.wait_for(/(worker \d listening on [\s\S]*){2}/)

            haraka.proc.kill('SIGUSR2')

            await haraka.wait_for(/Reload complete, workers: \["3","4"\]/)
            assert.equal(haraka.exited, false)
        })

        it('is ignored without cluster', async (t) => {
            const haraka = await start_haraka(t, { smtp_ini: 'nodes=0\n' })
            await haraka.wait_for(/Listening on /)

            haraka.proc.kill('SIGUSR2')

            await haraka.wait_for(/SIGUSR2 received, ignored/)
            assert.equal(haraka.exited, false)
        })
    },
)
