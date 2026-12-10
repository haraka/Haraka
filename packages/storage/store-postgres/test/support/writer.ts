import type { AccountId, MailboxId } from '@haraka/core'
import { createPostgresDriver } from '@haraka/store-postgres'
import { workload } from './workload.ts'

/** `node writer.ts <url> <schema> <account> <ops> <mailbox,...>`: the concurrency test's second OS process. */
async function main(url: string, schema: string, account: string, ops: number, boxes: string) {
  const driver = createPostgresDriver({ connectionString: url, schema, pool: { max: 4 } })
  const d = await driver.open(account as AccountId)
  const lanes = await Promise.all(
    [0, 1, 2].map((lane) => workload(d, boxes.split(',') as MailboxId[], ops, `p${process.pid}.${lane}`)),
  )
  process.stdout.write(JSON.stringify(lanes.flat()))
  await driver.close()
}

if (import.meta.main) {
  const [url, schema, account, ops, boxes] = process.argv.slice(2) as [string, string, string, string, string]
  await main(url, schema, account, Number(ops), boxes)
}
