import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type AccountId, type Grantee, type PrincipalId, retryBusy, type TenantId } from '@haraka/core'
import type { ShareIndexDriver, ShareIndexEntry } from '@haraka/store'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS share_index (
  account TEXT NOT NULL,
  kind TEXT NOT NULL,
  object TEXT NOT NULL,
  grantee TEXT NOT NULL,
  tenant TEXT,
  rights TEXT NOT NULL,
  PRIMARY KEY (account, kind, object, grantee)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS share_index_grantee ON share_index (grantee);
CREATE TABLE IF NOT EXISTS share_subscribed (
  principal TEXT NOT NULL,
  account TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (principal, account)
) WITHOUT ROWID;
`

type Row = Record<string, unknown>

const toEntry = (r: Row): ShareIndexEntry => ({
  grantee: r.grantee as Grantee,
  tenant: r.tenant as TenantId | null,
  account: r.account as AccountId,
  kind: r.kind as ShareIndexEntry['kind'],
  object: r.object as string,
  rights: r.rights as string,
})

/**
 * The share index of a SQLite installation: `sharing.sqlite` beside the account files, shared by every process
 * (WAL, a busy timeout). Discovery only: `haraka store verify` rebuilds it from the accounts.
 */
export function createSqliteShareIndex(file: string): ShareIndexDriver {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  // busy_timeout first: every worker opens sharing.sqlite at start, racing for the WAL switch
  db.exec('PRAGMA busy_timeout = 5000')
  retryBusy(() => {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(SCHEMA)
  })
  const all = (sql: string, ...params: (string | number | null)[]) => db.prepare(sql).all(...params) as Row[]
  const run = (sql: string, ...params: (string | number | null)[]) => db.prepare(sql).run(...params)
  const tx = (fn: () => void) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return {
    async find(grantees, tenant) {
      return all(
        `SELECT * FROM share_index WHERE grantee IN (SELECT value FROM json_each(?))
         AND (grantee != 'anyone' OR tenant IS ?) ORDER BY account, kind, object, grantee`,
        JSON.stringify(grantees),
        tenant,
      ).map(toEntry)
    },
    async replace(account, kind, object, rows) {
      tx(() => {
        run('DELETE FROM share_index WHERE account = ? AND kind = ? AND object = ?', account, kind, object)
        for (const r of rows)
          run(
            'INSERT INTO share_index (account, kind, object, grantee, tenant, rights) VALUES (?, ?, ?, ?, ?, ?)',
            account,
            kind,
            object,
            r.grantee,
            r.tenant,
            r.rights,
          )
      })
    },
    async entriesOf(account) {
      return all('SELECT * FROM share_index WHERE account = ? ORDER BY kind, object, grantee', account).map(toEntry)
    },
    async removeAccount(account) {
      tx(() => {
        run('DELETE FROM share_index WHERE account = ?', account)
        run('DELETE FROM share_subscribed WHERE account = ?', account)
      })
    },
    async removeGrantee(grantee) {
      tx(() => {
        run('DELETE FROM share_index WHERE grantee = ?', grantee)
        run('DELETE FROM share_subscribed WHERE principal = ?', grantee)
      })
    },
    async setSubscribed(principal, account, count) {
      if (count > 0)
        run(
          `INSERT INTO share_subscribed (principal, account, count) VALUES (?, ?, ?)
           ON CONFLICT DO UPDATE SET count = excluded.count`,
          principal,
          account,
          count,
        )
      else run('DELETE FROM share_subscribed WHERE principal = ? AND account = ?', principal, account)
    },
    async subscribedAccounts(principal: PrincipalId) {
      return all('SELECT account FROM share_subscribed WHERE principal = ? ORDER BY account', principal).map(
        (r) => r.account as AccountId,
      )
    },
    async close() {
      db.close()
    },
  }
}
