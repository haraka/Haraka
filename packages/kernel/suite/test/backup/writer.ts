import { DatabaseSync } from 'node:sqlite'

// Commits to both tables in one transaction, as fast as it can, until it is killed.
const db = new DatabaseSync(process.argv[2] as string, { timeout: 30_000 })
db.exec('PRAGMA wal_autocheckpoint=0')
const a = db.prepare('INSERT INTO a VALUES (?)')
const b = db.prepare('INSERT INTO b VALUES (?)')
process.send?.('ready')
for (let n = 1; ; n++) {
  db.exec('BEGIN')
  a.run(n)
  b.run(n)
  db.exec('COMMIT')
}
