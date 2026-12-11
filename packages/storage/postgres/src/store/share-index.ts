import type { AccountId, Grantee, TenantId } from 'haraka/core'
import type { ShareIndexDriver, ShareIndexEntry } from 'haraka-suite/store'
import { type Db, query, transaction } from './sql.ts'

type Row = Record<string, unknown>

const toEntry = (r: Row): ShareIndexEntry => ({
  grantee: r.grantee as Grantee,
  tenant: r.tenant as TenantId | null,
  account: r.account as AccountId,
  kind: r.kind as ShareIndexEntry['kind'],
  object: r.object as string,
  rights: r.rights as string,
})

/** The share index of a Postgres installation: two tables in the store schema, shared by every node. */
export function postgresShareIndex(pool: Db, retries: number): ShareIndexDriver {
  return {
    async find(grantees, tenant, signal) {
      return (
        await query<Row>(
          pool,
          `SELECT * FROM share_index WHERE grantee = ANY($1::text[])
           AND (grantee <> 'anyone' OR tenant IS NOT DISTINCT FROM $2) ORDER BY account, kind, object, grantee`,
          [grantees, tenant],
          signal,
        )
      ).map(toEntry)
    },
    async replace(account, kind, object, rows, signal) {
      await transaction(
        pool,
        { retries },
        async (tx) => {
          await tx.query('DELETE FROM share_index WHERE account = $1 AND kind = $2 AND object = $3', [
            account,
            kind,
            object,
          ])
          if (rows.length)
            await tx.query(
              `INSERT INTO share_index (account, kind, object, grantee, tenant, rights)
               SELECT $1, $2, $3, u.grantee, u.tenant, u.rights FROM unnest($4::text[], $5::text[], $6::text[])
               AS u(grantee, tenant, rights)`,
              [account, kind, object, rows.map((r) => r.grantee), rows.map((r) => r.tenant), rows.map((r) => r.rights)],
            )
        },
        signal,
      )
    },
    async entriesOf(account, signal) {
      return (
        await query<Row>(
          pool,
          'SELECT * FROM share_index WHERE account = $1 ORDER BY kind, object, grantee',
          [account],
          signal,
        )
      ).map(toEntry)
    },
    async removeAccount(account, signal) {
      await query(pool, 'DELETE FROM share_index WHERE account = $1', [account], signal)
      await query(pool, 'DELETE FROM share_subscribed WHERE account = $1', [account], signal)
    },
    async removeGrantee(grantee, signal) {
      await query(pool, 'DELETE FROM share_index WHERE grantee = $1', [grantee], signal)
      await query(pool, 'DELETE FROM share_subscribed WHERE principal = $1', [grantee], signal)
    },
    async setSubscribed(principal, account, count, signal) {
      if (count > 0)
        await query(
          pool,
          `INSERT INTO share_subscribed (principal, account, count) VALUES ($1, $2, $3)
           ON CONFLICT (principal, account) DO UPDATE SET count = EXCLUDED.count`,
          [principal, account, count],
          signal,
        )
      else
        await query(
          pool,
          'DELETE FROM share_subscribed WHERE principal = $1 AND account = $2',
          [principal, account],
          signal,
        )
    },
    async subscribedAccounts(principal, signal) {
      return (
        await query<{ account: AccountId }>(
          pool,
          'SELECT account FROM share_subscribed WHERE principal = $1 ORDER BY account',
          [principal],
          signal,
        )
      ).map((r) => r.account)
    },
    /** The pool is the driver's; `PostgresDriver.close` ends it. */
    async close() {},
  }
}
