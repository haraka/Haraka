import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * The invariants of a queue file: SQLite's own checks, the trigger-kept `dests` counters against the items, and
 * `bodies.refs` against the items, with a blob for every body. Returns failures.
 */
export async function checkQueueDb(dir: string): Promise<string[]> {
  const db = new DatabaseSync(path.join(dir, 'queue.sqlite'), { readOnly: true })
  try {
    const failures: string[] = []
    const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]
    if (integrity[0]?.integrity_check !== 'ok') failures.push(`integrity_check: ${JSON.stringify(integrity)}`)
    const drift = db
      .prepare(
        `SELECT d.key, d.n_ready, d.n_waiting, d.n_leased, d.n_quarantined, d.bytes, d.wait_next, c.*
         FROM dests d LEFT JOIN (SELECT dest_id, sum(state = 0) AS r, sum(state = 1) AS w, sum(state = 2) AS l,
           sum(state = 3) AS q, sum(size) AS b, min(CASE WHEN state = 1 THEN next_at END) AS n
           FROM items GROUP BY dest_id) c ON c.dest_id = d.id
         WHERE c.dest_id IS NULL OR d.n_ready != c.r OR d.n_waiting != c.w OR d.n_leased != c.l
           OR d.n_quarantined != c.q OR d.bytes != c.b OR d.wait_next IS NOT c.n`,
      )
      .all()
    for (const row of drift) failures.push(`dests counters drifted: ${JSON.stringify(row)}`)
    const refs = db
      .prepare(
        `SELECT b.id, b.refs, count(i.seq) AS n FROM bodies b LEFT JOIN items i ON i.body = b.id
         GROUP BY b.id HAVING b.refs != n`,
      )
      .all()
    for (const row of refs) failures.push(`body refs drifted: ${JSON.stringify(row)}`)
    const unowned = db.prepare('SELECT DISTINCT body FROM items WHERE body NOT IN (SELECT id FROM bodies)').all()
    for (const row of unowned) failures.push(`item body without a bodies row: ${JSON.stringify(row)}`)
    for (const { id } of db.prepare('SELECT id FROM bodies').all() as { id: string }[]) {
      const file = path.join(dir, 'bodies', id.slice(0, 2), id)
      if (!(await fs.stat(file).catch(() => null))) failures.push(`body blob ${id} missing`)
    }
    return failures
  } finally {
    db.close()
  }
}
