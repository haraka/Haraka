import fs from 'node:fs/promises'
import path from 'node:path'
import { type QueueRef, sql } from './db.ts'

/**
 * The invariants of a queue schema: a body row for every item's body, a blob for every body row. Returns failures. A
 * body row without items is allowed: a crash after the commit that ended its last item leaves it to the sweep.
 */
export async function checkQueuePg(ref: QueueRef): Promise<string[]> {
  const failures: string[] = []
  const unowned = await sql(ref, 'SELECT DISTINCT body FROM items WHERE body NOT IN (SELECT id FROM bodies)')
  for (const row of unowned) failures.push(`item body without a bodies row: ${JSON.stringify(row)}`)
  for (const { id } of await sql<{ id: string }>(ref, 'SELECT id FROM bodies')) {
    const file = path.join(ref.dir, 'bodies', id.slice(0, 2), id)
    if (!(await fs.stat(file).catch(() => null))) failures.push(`body blob ${id} missing`)
  }
  return failures
}
