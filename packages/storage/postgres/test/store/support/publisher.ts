import type { ChangeBeacon } from 'haraka-suite/store'
import { createPostgresNotifier } from '#store'

/** `node publisher.ts <url> <channel> <beacons JSON>`: publishes from a second OS process, modseq as a string. */
async function main(url: string, channel: string, beacons: string) {
  const n = createPostgresNotifier({ connectionString: url, channel })
  for (const b of JSON.parse(beacons) as (Omit<ChangeBeacon, 'modseq'> & { modseq: string })[])
    await n.publish({ ...b, modseq: BigInt(b.modseq) })
  await n.close()
}

if (import.meta.main) await main(process.argv[2] as string, process.argv[3] as string, process.argv[4] as string)
