/**
 * Soak: sessions of one account over 200 simulated days, then a table of when each ended and why. Not part of the
 * test run. From the repo root:
 *
 *   node packages/kernel/suite/test/auth/sessions-soak.ts
 *
 * A SessionStore with the default auth.ini lifetimes runs on the SQL KV and an injected clock (30-minute steps). Each
 * device uses its session on its own schedule and signs in again when the session is gone.
 */
import { migrate, openSqliteDb, SessionStore, SqlKeyValueStore, type WebSession } from '#auth'
import type { PrincipalId } from 'haraka/core'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const START = Date.UTC(2026, 0, 5, 0, 0, 0) // a Monday
const DAYS = 200
const PRINCIPAL = 'principal-matt' as PrincipalId

let now = START
const db = openSqliteDb(':memory:')
await migrate(db)
const store = new SessionStore({
  kv: new SqlKeyValueStore(db, () => now),
  idleMs: 8 * HOUR,
  absoluteMs: 30 * DAY,
  rememberIdleMs: 30 * DAY,
  rememberAbsoluteMs: 180 * DAY,
  now: () => now,
})

type Reason = 'idle' | 'absolute' | 'evicted' | 'revoked' | 'still live'

interface Tracked {
  readonly device: string
  readonly remember: boolean
  readonly token: string
  readonly signedIn: number
  lastUsed: number
  snapshot: WebSession
  endedAt?: number
  reason?: Reason
}

const all: Tracked[] = []
const revoking = new Set<string>()

async function signIn(device: string, remember: boolean): Promise<Tracked> {
  const { token, session } = await store.create(
    { principal: PRINCIPAL, username: 'matt', credential: 'password', mechanism: 'PASSWORD' },
    'cookie',
    undefined,
    undefined,
    undefined,
    remember,
  )
  const tracked: Tracked = { device, remember, token, signedIn: now, lastUsed: now, snapshot: session }
  all.push(tracked)
  return tracked
}

const day = (ms: number) => {
  const t = ms - START
  const hh = String(Math.floor((t % DAY) / HOUR)).padStart(2, '0')
  const mm = String(Math.floor((t % HOUR) / MIN)).padStart(2, '0')
  return `d${Math.floor(t / DAY)} ${hh}:${mm}`
}

/** A device: when it uses its session, and whether its sign-in ticks the box. */
interface Device {
  readonly name: string
  readonly remember: boolean
  readonly uses: (at: number) => boolean
  current?: Tracked
}

const weekday = (at: number) => ((at - START) / DAY) % 7 < 5
const hourOf = (at: number) => ((at - START) % DAY) / HOUR
const dayOf = (at: number) => Math.floor((at - START) / DAY)

const devices: Device[] = [
  {
    name: 'phone',
    remember: true,
    // three times a day, except a 13-day holiday offline
    uses: (at) => [7.5, 13, 21].includes(hourOf(at)) && !(dayOf(at) >= 60 && dayOf(at) < 73),
  },
  {
    name: 'laptop (abandoned at d90)',
    remember: true,
    uses: (at) => weekday(at) && dayOf(at) < 90 && [9, 15].includes(hourOf(at)),
  },
  { name: 'work PC (box unticked)', remember: false, uses: (at) => weekday(at) && hourOf(at) >= 9 && hourOf(at) <= 17 },
  { name: 'tablet (every 45 days)', remember: true, uses: (at) => hourOf(at) === 10 && dayOf(at) % 45 === 44 },
  { name: 'kiosk (every 29 days)', remember: true, uses: (at) => hourOf(at) === 10 && dayOf(at) % 29 === 28 },
]

async function check(t: Tracked, touch: boolean): Promise<boolean> {
  if (t.endedAt !== undefined) return false
  const s = await store.get(t.token, undefined, touch)
  if (s) {
    t.snapshot = s
    if (touch) t.lastUsed = now
    return true
  }
  t.endedAt = now
  const end = store.endsAt(t.snapshot)
  t.reason = revoking.has(t.token) ? 'revoked' : now >= end.at ? end.because : 'evicted'
  return false
}

for (; now < START + DAYS * DAY; now += 30 * MIN) {
  // a second sweep without touching finds sessions that vanished while their device was away
  for (const t of all) if (t.endedAt === undefined) await check(t, false)
  for (const d of devices) {
    if (!d.uses(now)) continue
    if (d.current && !(await check(d.current, true))) d.current = undefined
    d.current ??= await signIn(d.name, d.remember)
  }
  // d100 12:00: 60 sign-ins on borrowed machines, every box ticked and never used again
  if (now === START + 100 * DAY + 12 * HOUR)
    for (let i = 0; i < 60; i++) await signIn(`borrowed machine ${i + 1}`, true)
  // d100 15:00: the laptop, abandoned at d90, is found and signed out by hand
  if (now === START + 100 * DAY + 15 * HOUR) {
    const laptop = all.find((t) => t.device.startsWith('laptop') && t.endedAt === undefined)
    if (laptop) {
      revoking.add(laptop.token)
      await store.revoke(laptop.token)
    }
  }
}
for (const t of all) if (t.endedAt === undefined) t.reason = 'still live'

const rows = all.filter((t) => !t.device.startsWith('borrowed'))
const borrowed = all.filter((t) => t.device.startsWith('borrowed'))
const pad = (s: string, n: number) => s.padEnd(n)
const line = (t: Tracked) =>
  `${pad(t.device, 28)}${pad(t.remember ? 'ticked' : 'unticked', 10)}${pad(day(t.signedIn), 11)}${pad(day(t.lastUsed), 11)}${pad(t.endedAt === undefined ? '-' : day(t.endedAt), 11)}${t.reason}`
const reasons = (list: Tracked[]) =>
  Object.entries(Object.groupBy(list, (t) => t.reason as string))
    .map(([reason, of]) => `${of?.length} ${reason}`)
    .join(', ')
const out: string[] = [
  `${DAYS} days from Monday 2026-01-05, 30-minute steps; idle 8h/absolute 30d, remember_idle 30d/remember_absolute 180d`,
  '',
  `${pad('device', 28)}${pad('box', 10)}${pad('signed in', 11)}${pad('last used', 11)}${pad('ended', 11)}reason`,
]
for (const [device, sessions] of Object.entries(Object.groupBy(rows, (t) => t.device))) {
  // a device that signs in again and again is one line: its sessions and how each ended
  if ((sessions?.length ?? 0) > 4)
    out.push(`${pad(device, 28)}${sessions?.length} sessions, one per sign-in: ${reasons(sessions ?? [])}`)
  else for (const t of sessions ?? []) out.push(line(t))
}
out.push('', `60 borrowed machines at d100 12:00: ${reasons(borrowed)}`)
process.stdout.write(`${out.join('\n')}\n`)
await db.close()
