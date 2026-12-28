import {
  CAP,
  deliver,
  expect,
  ics,
  Jmap,
  type Json,
  longDate,
  newUser,
  openInvite,
  plain,
  evidence,
  signedIn,
  suiteLogin,
  test,
  type User,
  withoutCapability,
} from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

const DAY = '2027-12-17'
const COMPACT = DAY.replaceAll('-', '')
const DATE = longDate(DAY)
/** 09:00 in New York is 14:00 in London in December. */
const NY_9 = `;TZID=America/New_York:${COMPACT}T090000`
const NY_10 = `;TZID=America/New_York:${COMPACT}T100000`

interface Mailbox {
  readonly user: User
  readonly jmap: Jmap
}

async function mailbox(prefix = 'inv'): Promise<Mailbox> {
  const user = await newUser(prefix)
  return { user, jmap: new Jmap(user) }
}

const sub = (n: string) => `${n} ${Math.random().toString(36).slice(2, 7)}`

/** An invitation to this mailbox's owner; `fields` override the defaults of `ics`. */
const request = (m: Mailbox, uid: string, fields: Partial<Parameters<typeof ics>[0]> = {}) =>
  ics({ uid, start: NY_9, attendees: [m.user.username], location: 'Room 4', ...fields })

/** Own events of the account by uid. */
async function stored(m: Mailbox, uid: string) {
  return (await m.jmap.events()).filter((e) => e.uid === uid)
}

const myStatus = (m: Mailbox, e: Json): string | undefined =>
  Object.values<Json>(e.participants ?? {}).find(
    (p) => String(p.calendarAddress ?? p.email ?? '').replace(/^mailto:/i, '') === m.user.username,
  )?.participationStatus

test('WM-INV-001: the card appears for a calendar attachment, with date, title, range, place and organiser', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const subject = sub('Invitation: Planning')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-001@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card).toBeVisible()
  await expect(card.getByRole('heading', { name: 'Planning' })).toBeVisible()
  await expect(card.locator('.invite-date')).toHaveText(/Dec\s*17/)
  expect(await plain(card)).toContain(`${DATE} 14:00 – 15:00`)
  await expect(card).toContainText('Room 4')
  await expect(card).toContainText('Organiser: Dave Lister <dave@example.net>')
})

test('WM-INV-002: one card per calendar part, and none without the calendars:parse capability', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the session is answered through page.route')
  const m = await mailbox()
  const subject = sub('Two parts')
  await deliver(m.jmap, {
    subject,
    parts: [
      request(m, 'inv-002a@example.net', { summary: 'First part' }),
      request(m, 'inv-002b@example.net', { summary: 'Second part' }),
    ],
  })
  await suiteLogin(page, browserName, m.user)
  await openInvite(page, subject)
  const cards = page.getByRole('region', { name: 'Invitation' })
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0).getByRole('heading')).toHaveText('First part')
  await expect(cards.nth(1).getByRole('heading')).toHaveText('Second part')

  // a server without the capability: the same message shows no card
  const bare = await page.context().newPage()
  await withoutCapability(bare, CAP.parse)
  await bare.goto(`/webmail/#/search/${encodeURIComponent(`subject:"${subject}"`)}`)
  await bare.locator('.row', { hasText: subject }).click()
  await expect(bare.locator('.message.expanded')).toBeVisible()
  await expect(bare.getByRole('region', { name: 'Invitation' })).toHaveCount(0)
})

test('WM-INV-003: a calendar text alternative and a file named .ics under another type both get a card', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const alt = sub('Alternative')
  const named = sub('Named ics')
  await deliver(m.jmap, {
    subject: alt,
    parts: [request(m, 'inv-003a@example.net', { summary: 'As alternative' })],
    as: 'body',
  })
  await deliver(m.jmap, {
    subject: named,
    parts: [request(m, 'inv-003b@example.net', { summary: 'By file name' })],
    type: 'application/octet-stream',
    name: 'x.ics',
  })
  await suiteLogin(page, browserName, m.user)
  await expect((await openInvite(page, alt)).getByRole('heading', { name: 'As alternative' })).toBeVisible()
  await expect((await openInvite(page, named)).getByRole('heading', { name: 'By file name' })).toBeVisible()
})

test('WM-INV-004: an all-day invitation reads "<date>, all day" with no time range', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('All day')
  await deliver(m.jmap, {
    subject,
    parts: [request(m, 'inv-004@example.net', { start: `;VALUE=DATE:${COMPACT}`, summary: 'Offsite' })],
  })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  expect(await plain(card)).toContain(`${DATE} all day`)
  expect(await plain(card)).not.toMatch(/\d:\d\d –/)
})

test('WM-INV-005: the card shows the invitation in the browser time zone (London, Los Angeles)', async ({
  browser,
  browserName,
  watch,
}) => {
  const m = await mailbox()
  const subject = sub('Zones')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-005@example.net')] })
  for (const [timezoneId, range] of [
    ['Europe/London', '14:00 – 15:00'],
    ['America/Los_Angeles', '6:00 – 7:00'],
  ] as const) {
    const { page, context } = await signedIn(browser, browserName, m.user, '', watch, { timezoneId, locale: 'en-GB' })
    const card = await openInvite(page, subject)
    expect(await plain(card), timezoneId).toMatch(new RegExp(`${DATE} 0?${range}`))
    await context.close()
  }
})

test('WM-INV-006: a weekly invitation has a muted recurrence sentence', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('Weekly')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-006@example.net', { rrule: 'FREQ=WEEKLY' })] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card.locator('.muted').filter({ hasText: /^Weekly/ })).toBeVisible()
})

test('WM-INV-007: a Teams or conference link gives a Join button that opens a new tab safely; a cancelled invitation has none', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const teams = sub('Teams')
  const conf = sub('Conference')
  const cancelled = sub('Cancelled call')
  const link = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0'
  await deliver(m.jmap, { subject: teams, parts: [request(m, 'inv-007a@example.net', { location: link })] })
  await deliver(m.jmap, {
    subject: conf,
    parts: [
      request(m, 'inv-007b@example.net', { extra: ['CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://meet.example/room-7'] }),
    ],
  })
  await deliver(m.jmap, {
    subject: cancelled,
    parts: [request(m, 'inv-007c@example.net', { method: 'CANCEL', location: link })],
  })
  await suiteLogin(page, browserName, m.user)
  let card = await openInvite(page, teams)
  let join = card.getByRole('link', { name: 'Join Microsoft Teams meeting' })
  await expect(join).toHaveAttribute('href', link)
  await expect(join).toHaveAttribute('target', '_blank')
  await expect(join).toHaveAttribute('rel', /noopener/)
  card = await openInvite(page, conf)
  join = card.getByRole('link', { name: 'Join video call' })
  await expect(join).toHaveAttribute('href', 'https://meet.example/room-7')
  card = await openInvite(page, cancelled)
  await expect(card.locator('.badge')).toHaveText('Cancelled')
  await expect(card.getByRole('link', { name: /Join/ })).toHaveCount(0)
})

test('WM-INV-008: Yes adds the event, shows the answer, and the local organiser receives the reply', async ({
  page,
  browserName,
}) => {
  const alice = await mailbox('inva')
  const bob = await mailbox('invb')
  const uid = `inv-008-${Date.now()}@suite.test`
  const subject = sub('Invitation: Review')
  // bob organises; his own copy exists without a message having gone out, the invitation arrives as mail
  const calendarId = await bob.jmap.calendarId()
  await bob.jmap.call('CalendarEvent/set', () => ({
    sendSchedulingMessages: false,
    create: {
      e: {
        uid,
        title: 'Review',
        calendarIds: { [calendarId]: true },
        start: '2027-12-17T14:00:00',
        timeZone: 'Europe/London',
        duration: 'PT1H',
        organizerCalendarAddress: `mailto:${bob.user.username}`,
        replyTo: { imip: `mailto:${bob.user.username}` },
        participants: {
          o: {
            name: 'Bob',
            roles: { owner: true, attendee: true },
            calendarAddress: `mailto:${bob.user.username}`,
            participationStatus: 'accepted',
          },
          a: {
            name: 'Alice',
            roles: { attendee: true },
            calendarAddress: `mailto:${alice.user.username}`,
            participationStatus: 'needs-action',
            expectReply: true,
          },
        },
      },
    },
  }))
  await deliver(alice.jmap, {
    subject,
    from: bob.user.username,
    authResults: ' mail.suite.test; dkim=pass header.d=suite.test',
    parts: [
      ics({
        uid,
        summary: 'Review',
        start: ';TZID=Europe/London:20271217T140000',
        organizer: bob.user.username,
        attendees: [alice.user.username],
      }),
    ],
  })
  await suiteLogin(page, browserName, alice.user)
  const card = await openInvite(page, subject)
  const yes = card.getByRole('button', { name: 'Yes' })
  await yes.click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Accepted')
  await expect(card).toContainText('Your reply: Accepted')
  await expect(yes).toHaveAttribute('aria-pressed', 'true')
  const mine = await stored(alice, uid)
  expect(mine).toHaveLength(1)
  expect(myStatus(alice, mine[0] as never)).toBe('accepted')
  await expect
    .poll(async () => myStatus(alice, (await stored(bob, uid))[0] as never), { message: 'the organiser got the reply' })
    .toBe('accepted')
})

test('WM-INV-009: Maybe is a tentative reply', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('Maybe')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-009@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await card.getByRole('button', { name: 'Maybe' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Maybe')
  await expect(card).toContainText('Your reply: Maybe')
  await expect(card.getByRole('button', { name: 'Maybe' })).toHaveAttribute('aria-pressed', 'true')
  expect(myStatus(m, (await stored(m, 'inv-009@example.net'))[0] as never)).toBe('tentative')
})

test('WM-INV-010: No declines; the event stays in the calendar as declined', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('Decline')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-010@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await card.getByRole('button', { name: 'No' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Declined')
  await expect(card).toContainText('Your reply: Declined')
  const mine = await stored(m, 'inv-010@example.net')
  expect(mine).toHaveLength(1)
  expect(myStatus(m, mine[0] as never)).toBe('declined')
})

test('WM-INV-011: changing the answer moves the pressed button and the "Your reply" line', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const subject = sub('Change')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-011@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await card.getByRole('button', { name: 'Yes' }).click()
  await expect(card).toContainText('Your reply: Accepted')
  await card.getByRole('button', { name: 'No' }).click()
  await expect(card).toContainText('Your reply: Declined')
  await expect(card.getByRole('button', { name: 'No' })).toHaveAttribute('aria-pressed', 'true')
  await expect(card.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'false')
  expect(await stored(m, 'inv-011@example.net')).toHaveLength(1)
})

test('WM-INV-012: the three answer buttons are disabled while the reply is being sent', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'page.route on the JMAP call')
  const m = await mailbox()
  const subject = sub('Slow')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-012@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  await page.route('**/jmap/api', async (route) => {
    if (route.request().postData()?.includes('CalendarEvent/set')) await gate
    await route.continue()
  })
  await card.getByRole('button', { name: 'Yes' }).click()
  for (const name of ['Yes', 'Maybe', 'No']) await expect(card.getByRole('button', { name })).toBeDisabled()
  release()
  for (const name of ['Yes', 'Maybe', 'No']) await expect(card.getByRole('button', { name })).toBeEnabled()
  await expect(card).toContainText('Your reply: Accepted')
})

test('WM-INV-013: a failed reply shows an error and leaves the card unchanged', async ({
  page,
  browserName,
  watch,
}) => {
  test.skip(browserName !== 'chromium', 'page.route on the JMAP call')
  const m = await mailbox()
  const subject = sub('Fails')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-013@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('CalendarEvent/set')) return route.continue()
    const calls = (JSON.parse(body) as { methodCalls: [string, unknown, string][] }).methodCalls
    await route.fulfill({
      json: {
        methodResponses: calls.map(([, , id]) => [
          'error',
          { type: 'serverFail', description: 'the store is down' },
          id,
        ]),
        sessionState: 'x',
      },
    })
  })
  watch.allow(/Failed to load resource|jmap\/api/)
  await card.getByRole('button', { name: 'Yes' }).click()
  const toast = page.getByRole('status').or(page.getByRole('alert'))
  await expect(toast.first()).toContainText(/store is down|server|failed|error/i)
  await expect(card).not.toContainText('Your reply')
  await expect(card.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'false')
  await expect(card.getByRole('button', { name: 'Yes' })).toBeEnabled()
  expect(await stored(m, 'inv-013@example.net')).toHaveLength(0)
})

/** The stored event a first invitation (answered Yes) leaves, then the updated and the older message to open. */
async function answeredThenUpdated(page: Parameters<typeof suiteLogin>[0], browserName: string, uid: string) {
  const m = await mailbox()
  const first = sub('Invitation: Planning')
  const update = sub('Updated invitation: Planning')
  await deliver(m.jmap, { subject: first, parts: [request(m, uid)] })
  await deliver(m.jmap, { subject: update, parts: [request(m, uid, { sequence: 1, start: NY_10 })] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, first)
  await card.getByRole('button', { name: 'Yes' }).click()
  await expect(card).toContainText('Your reply: Accepted')
  return { m, first, update }
}

test('WM-INV-014: an authenticated update is badged Updated, with the new time and no pressed answer, and answering clears it', async ({
  page,
  browserName,
}) => {
  const { m, update } = await answeredThenUpdated(page, browserName, 'inv-014@example.net')
  const card = await openInvite(page, update)
  await expect(card.locator('.badge')).toHaveText('Updated')
  expect(await plain(card)).toContain('15:00 – 16:00')
  for (const name of ['Yes', 'Maybe', 'No'])
    await expect(card.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false')
  await card.getByRole('button', { name: 'Maybe' }).click()
  await expect(card).toContainText('Your reply: Maybe')
  await expect(card.locator('.badge')).toHaveCount(0)
  const events = await stored(m, 'inv-014@example.net')
  expect(events).toHaveLength(1)
  expect(events[0]?.sequence).toBe(1)
  expect(events[0]?.start).toContain('T10:00:00')
  expect(myStatus(m, events[0] as never)).toBe('tentative')
})

test('WM-INV-016: after the update is answered, the older invitation says a newer version is in the calendar and offers no answers', async ({
  page,
  browserName,
}) => {
  const { first, update } = await answeredThenUpdated(page, browserName, 'inv-016@example.net')
  const updated = await openInvite(page, update)
  await updated.getByRole('button', { name: 'Yes' }).click()
  await expect(updated).toContainText('Your reply: Accepted')
  const card = await openInvite(page, first)
  await expect(card).toContainText('A newer version is in your calendar.')
  await expect(card.getByRole('button', { name: /^(Yes|Maybe|No)$/ })).toHaveCount(0)
})

/** A stored, answered invitation and the same UID's sequence-1 "update" that this server did not authenticate. */
async function forgedUpdate(page: Parameters<typeof suiteLogin>[0], browserName: string, uid: string) {
  const m = await mailbox()
  const first = sub('Invitation: Planning')
  const forged = sub('Forged update')
  await deliver(m.jmap, { subject: first, parts: [request(m, uid)] })
  await deliver(m.jmap, { subject: forged, authResults: null, parts: [request(m, uid, { sequence: 1, start: NY_10 })] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, first)
  await card.getByRole('button', { name: 'Yes' }).click()
  await expect(card).toContainText('Your reply: Accepted')
  return { m, forged }
}

test("WM-INV-015: an update without the server's authentication is a new invitation, answered under a new UID", async ({
  page,
  browserName,
}) => {
  const uid = 'inv-015@example.net'
  const { m, forged } = await forgedUpdate(page, browserName, uid)
  const card = await openInvite(page, forged)
  await expect(card.locator('.badge')).toHaveCount(0)
  await expect(card).not.toContainText('Your reply')
  await expect(card.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'false')
  await card.getByRole('button', { name: 'No' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Declined')
  await expect.poll(async () => (await m.jmap.events()).filter((e) => e.title === 'Planning').length).toBe(2)
  const events = (await m.jmap.events()).filter((e) => e.title === 'Planning')
  expect(new Set(events.map((e) => e.uid)).size, 'a second event under another uid').toBe(2)
  const original = events.find((e) => e.uid === uid)
  expect(original?.start, 'the stored event is untouched').toContain('T09:00:00')
  expect(original?.sequence ?? 0).toBe(0)
  expect(myStatus(m, original as never)).toBe('accepted')
})

test('WM-INV-015: after answering such an invitation the card shows the answer', async ({ page, browserName }) => {
  const { forged } = await forgedUpdate(page, browserName, 'inv-015b@example.net')
  const card = await openInvite(page, forged)
  await card.getByRole('button', { name: 'No' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Declined')
  await evidence(page, 'w4-book-01')
  await expect(card).toContainText('Your reply: Declined')
  await expect(card.getByRole('button', { name: 'No' })).toHaveAttribute('aria-pressed', 'true')
})

test('WM-INV-015: a second click on the same answer makes no third event', async ({ page, browserName }) => {
  const { m, forged } = await forgedUpdate(page, browserName, 'inv-015c@example.net')
  const card = await openInvite(page, forged)
  await card.getByRole('button', { name: 'No' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Declined')
  await expect.poll(async () => (await m.jmap.events()).filter((e) => e.title === 'Planning').length).toBe(2)
  const again = page.waitForResponse(
    (r) => r.url().includes('/jmap/api') && (r.request().postData() ?? '').includes('CalendarEvent/set'),
  )
  await card.getByRole('button', { name: 'No' }).click()
  await again
  expect((await m.jmap.events()).filter((e) => e.title === 'Planning')).toHaveLength(2)
})

test('WM-INV-017: a cancellation is badged Cancelled with no join button and no answers', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const subject = sub('Cancelled: Planning')
  await deliver(m.jmap, {
    subject,
    parts: [request(m, 'inv-017@example.net', { method: 'CANCEL', location: 'https://meet.jit.si/x' })],
  })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card.locator('.badge')).toHaveText('Cancelled')
  await expect(card.getByRole('link', { name: /Join/ })).toHaveCount(0)
  await expect(card.getByRole('button', { name: /^(Yes|Maybe|No)$/ })).toHaveCount(0)
})

test('WM-INV-018: "Remove from calendar" deletes the stored copy and sends nothing', async ({ page, browserName }) => {
  const m = await mailbox()
  const uid = 'inv-018@example.net'
  const first = sub('Invitation')
  const gone = sub('Cancelled')
  await deliver(m.jmap, { subject: first, parts: [request(m, uid)] })
  await deliver(m.jmap, { subject: gone, parts: [request(m, uid, { method: 'CANCEL', sequence: 1 })] })
  await suiteLogin(page, browserName, m.user)
  let card = await openInvite(page, first)
  await card.getByRole('button', { name: 'Yes' }).click()
  await expect(card).toContainText('Your reply: Accepted')
  const before = await m.jmap.subjects()
  card = await openInvite(page, gone)
  await card.getByRole('button', { name: 'Remove from calendar' }).click()
  await expect(page.getByRole('status')).toContainText('Removed from your calendar')
  await expect(card.getByRole('button', { name: 'Remove from calendar' })).toHaveCount(0)
  expect(await stored(m, uid)).toHaveLength(0)
  expect(await m.jmap.subjects(), 'no message was sent to anyone').toEqual(before)
})

test('WM-INV-019: a cancellation with no stored copy shows the badge only', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('Cancelled alone')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-019@example.net', { method: 'CANCEL' })] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card.locator('.badge')).toHaveText('Cancelled')
  await expect(card.getByRole('button', { name: 'Remove from calendar' })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Show in calendar' })).toHaveCount(0)
})

test('WM-INV-020: a cancellation without authentication is labelled Not verified and does not offer to remove the stored copy', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const uid = 'inv-020@example.net'
  const first = sub('Invitation')
  const forged = sub('Forged cancel')
  await deliver(m.jmap, { subject: first, parts: [request(m, uid)] })
  await deliver(m.jmap, {
    subject: forged,
    authResults: null,
    parts: [request(m, uid, { method: 'CANCEL', sequence: 1 })],
  })
  await suiteLogin(page, browserName, m.user)
  let card = await openInvite(page, first)
  await card.getByRole('button', { name: 'Yes' }).click()
  await expect(card).toContainText('Your reply: Accepted')
  card = await openInvite(page, forged)
  await expect(card.locator('.badge')).toHaveText('Not verified')
  await expect(card).toContainText('did not come from the organiser')
  await expect(card.getByRole('button', { name: 'Remove from calendar' })).toHaveCount(0)
  expect(await stored(m, uid), 'the stored copy is untouched').toHaveLength(1)
})

test('WM-INV-020: a cancellation of an event the user has no copy of, without authentication, is labelled Not verified', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const forged = sub('Forged cancel alone')
  await deliver(m.jmap, {
    subject: forged,
    authResults: null,
    parts: [request(m, 'inv-020b@example.net', { method: 'CANCEL' })],
  })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, forged)
  await expect(card.locator('.badge')).toHaveText('Not verified')
  await expect(card.getByRole('button', { name: /^(Yes|Maybe|No)$/ })).toHaveCount(0)
})

test('WM-INV-021: an invitation for someone else, a PUBLISH and a file with no METHOD are added with "Add to calendar", and a newer one updates', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const elsewhere = sub('For someone else')
  const publish = sub('Published')
  const plainIcs = sub('No method')
  const newer = sub('Newer version')
  await deliver(m.jmap, {
    subject: elsewhere,
    parts: [request(m, 'inv-021a@example.net', { attendees: ['someone.else@example.org'], summary: 'Bcc invite' })],
  })
  await deliver(m.jmap, {
    subject: publish,
    parts: [request(m, 'inv-021b@example.net', { method: 'PUBLISH', attendees: [], summary: 'Public talk' })],
  })
  await deliver(m.jmap, {
    subject: plainIcs,
    parts: [request(m, 'inv-021c@example.net', { method: null, attendees: [], summary: 'Plain file' })],
  })
  await deliver(m.jmap, {
    subject: newer,
    parts: [
      request(m, 'inv-021a@example.net', {
        attendees: ['someone.else@example.org'],
        summary: 'Bcc invite',
        sequence: 1,
        start: NY_10,
      }),
    ],
  })
  await suiteLogin(page, browserName, m.user)
  for (const [subject, uid] of [
    [elsewhere, 'inv-021a@example.net'],
    [publish, 'inv-021b@example.net'],
    [plainIcs, 'inv-021c@example.net'],
  ] as const) {
    const card = await openInvite(page, subject)
    await expect(card.getByRole('button', { name: /^(Yes|Maybe|No)$/ }), subject).toHaveCount(0)
    await card.getByRole('button', { name: 'Add to calendar' }).click()
    await expect(page.getByRole('status')).toContainText('Added to your calendar')
    await expect.poll(async () => (await stored(m, uid)).length, { message: subject }).toBe(1)
  }
  const card = await openInvite(page, newer)
  await expect(card.locator('.badge')).toHaveText('Updated')
  await card.getByRole('button', { name: 'Update in calendar' }).click()
  await expect(page.getByRole('status')).toContainText('Updated in your calendar')
  expect((await stored(m, 'inv-021a@example.net'))[0]?.start).toContain('T10:00:00')
})

test('WM-INV-022: "Show in calendar" opens the week of the invitation, with the event in it', async ({
  page,
  browserName,
}) => {
  const m = await mailbox()
  const subject = sub('Show me')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-022@example.net')] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card.getByRole('button', { name: 'Show in calendar' })).toHaveCount(0)
  await card.getByRole('button', { name: 'Yes' }).click()
  await expect(card).toContainText('Your reply: Accepted')
  await card.getByRole('button', { name: 'Show in calendar' }).click()
  await expect(page).toHaveURL(new RegExp(`#/calendar/week/${DAY}$`))
  await expect(page.locator('.event-box[data-event="Planning"]')).toBeVisible()
  await expect(page.locator(`.cal-col[data-day="${DAY}"] .event-box[data-event="Planning"]`)).toBeVisible()
})

test('WM-INV-023: an invitation without a title shows "(No title)"', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('Untitled')
  await deliver(m.jmap, { subject, parts: [request(m, 'inv-023@example.net', { summary: '' })] })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card.getByRole('heading', { name: '(No title)' })).toBeVisible()
})

test('WM-INV-024: the card in French (badges, buttons) and in the pseudo-language', async ({ page, browserName }) => {
  const m = await mailbox()
  const first = sub('Invitation')
  const update = sub('Update')
  const gone = sub('Cancel')
  const uid = 'inv-024@example.net'
  await deliver(m.jmap, { subject: first, parts: [request(m, uid)] })
  await deliver(m.jmap, { subject: update, parts: [request(m, uid, { sequence: 1, start: NY_10 })] })
  await deliver(m.jmap, { subject: gone, parts: [request(m, uid, { method: 'CANCEL', sequence: 2 })] })
  await suiteLogin(page, browserName, m.user)
  const open = async (lang: string, subject: string) => {
    await page.goto(`/webmail/?lang=${lang}#/search/${encodeURIComponent(`subject:"${subject}"`)}`)
    await expect(page.locator('html')).toHaveAttribute('lang', lang)
    await page.locator('.row').filter({ hasText: subject }).first().click()
    return page.locator('section.invite')
  }
  let card = await open('fr-CA', first)
  await card.locator('.rsvp button').first().click()
  await expect(card).toContainText('Votre réponse')
  card = await open('fr-CA', update)
  await expect(card.locator('.badge')).toHaveText('Modifiée')
  card = await open('fr-CA', gone)
  await expect(card.locator('.badge')).toHaveText('Annulée')
  await expect(card.getByRole('button', { name: 'Afficher dans le calendrier' })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Retirer du calendrier' })).toBeVisible()
  card = await open('en-XA', gone)
  for (const b of await card.locator('button, .badge').all()) expect(await b.textContent()).toMatch(/^\[.*\]$/s)
})

// WM-INV-025 (phone) is in inv-phone.audit.ts.

/** Alice invites bob from the calendar editor: the event is in bob's calendar through local scheduling (RFC 6638). */
async function invite(
  alice: Awaited<ReturnType<typeof signedIn>>['page'],
  bob: User,
  title: string,
  day: string,
  options: { send?: boolean } = {},
) {
  await alice.getByRole('button', { name: 'New event' }).click()
  const dialog = alice.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').fill(title)
  await dialog.getByLabel('Starts').fill(day)
  await dialog.getByLabel('Start time').fill('11:00')
  await dialog.getByLabel('Ends', { exact: true }).fill(day)
  await dialog.getByLabel('End time').fill('12:00')
  await dialog.getByLabel('Participants').fill(`Bea Builder <${bob.username}>`)
  const send = dialog.getByLabel('Send invitations and updates to participants')
  await expect(send).toBeChecked()
  if (options.send === false) await send.uncheck()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(alice.locator(`.event-box[data-event="${title}"]`)).toBeVisible()
}

const WEEK = '#/calendar/week/2027-01-11'
const EVENT_DAY = '2027-01-12'

test('WM-INV-026: an invited user answers Yes in the event popover; the organiser sees Accepted', async ({
  browser,
  browserName,
  watch,
}) => {
  const [a, b] = [await newUser('inva'), await newUser('invb')]
  const alice = await signedIn(browser, browserName, a, WEEK, watch)
  await invite(alice.page, b, 'Popover reply', EVENT_DAY)
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  const copy = bob.page.locator('.event-box[data-event="Popover reply"]')
  await copy.click()
  const going = bob.page.locator('.event-popover').getByRole('group', { name: 'Going?' })
  await going.getByRole('button', { name: 'Yes' }).click()
  await expect(bob.page.getByRole('status')).toContainText('Reply sent: Accepted')
  await expect(going.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true')
  await alice.page.reload()
  await alice.page.locator('.event-box[data-event="Popover reply"]').click()
  await expect(
    alice.page.getByRole('list', { name: 'Replies' }).getByRole('listitem').filter({ hasText: 'Bea Builder' }),
  ).toContainText('Accepted')
})

test('WM-INV-027: the invited user answers from the right-click menu; the current answer is a checked item', async ({
  browser,
  browserName,
  watch,
}) => {
  const [a, b] = [await newUser('inva'), await newUser('invb')]
  const alice = await signedIn(browser, browserName, a, WEEK, watch)
  await invite(alice.page, b, 'Menu reply', EVENT_DAY)
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  const copy = bob.page.locator('.event-box[data-event="Menu reply"]')
  await copy.click({ button: 'right' })
  await bob.page.getByRole('menuitemcheckbox', { name: 'Going: Maybe' }).click()
  await expect(bob.page.getByRole('status')).toContainText('Reply sent: Maybe')
  await copy.click({ button: 'right' })
  await expect(bob.page.getByRole('menuitemcheckbox', { name: 'Going: Maybe' })).toHaveAttribute('aria-checked', 'true')
  await expect(bob.page.getByRole('menuitemcheckbox', { name: 'Going: Yes' })).toHaveAttribute('aria-checked', 'false')
  await bob.page.keyboard.press('Escape')
  const mine = (await new Jmap(b).eventsTitled('Menu reply'))[0] as Record<string, never>
  expect(myStatus({ user: b, jmap: new Jmap(b) }, mine)).toBe('tentative')
})

test('WM-INV-028: the invited user answers No from the edit dialog; it saves the answer and closes', async ({
  browser,
  browserName,
  watch,
}) => {
  const [a, b] = [await newUser('inva'), await newUser('invb')]
  const alice = await signedIn(browser, browserName, a, WEEK, watch)
  await invite(alice.page, b, 'Dialog reply', EVENT_DAY)
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  await bob.page.locator('.event-box[data-event="Dialog reply"]').click()
  await bob.page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  const edit = bob.page.getByRole('dialog', { name: 'Edit event' })
  await edit.getByRole('button', { name: 'No' }).click()
  await expect(edit).toBeHidden()
  await expect(bob.page.getByRole('status')).toContainText('Reply sent: Declined')
  const mine = (await new Jmap(b).eventsTitled('Dialog reply'))[0] as Record<string, never>
  expect(myStatus({ user: b, jmap: new Jmap(b) }, mine)).toBe('declined')
})

test('WM-INV-029: the organiser reopens the event and sees "Bea Builder · Accepted"', async ({
  browser,
  browserName,
  watch,
}) => {
  const [a, b] = [await newUser('inva'), await newUser('invb')]
  const alice = await signedIn(browser, browserName, a, WEEK, watch)
  await invite(alice.page, b, 'Replies shown', EVENT_DAY)
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  await bob.page.locator('.event-box[data-event="Replies shown"]').click()
  await bob.page
    .locator('.event-popover')
    .getByRole('group', { name: 'Going?' })
    .getByRole('button', { name: 'Yes' })
    .click()
  await expect(bob.page.getByRole('status')).toContainText('Reply sent: Accepted')
  await alice.page.reload()
  await alice.page.locator('.event-box[data-event="Replies shown"]').click()
  const row = alice.page.getByRole('list', { name: 'Replies' }).getByRole('listitem').filter({ hasText: 'Bea Builder' })
  expect((await plain(row)).replace(/\s*·\s*/, ' · ')).toContain('Bea Builder · Accepted')
})

test('WM-INV-030: saving with "Send invitations" ticked puts the event in the invitee\'s calendar; unticked does not', async ({
  browser,
  browserName,
  watch,
}) => {
  const [a, b] = [await newUser('inva'), await newUser('invb')]
  const alice = await signedIn(browser, browserName, a, WEEK, watch)
  await invite(alice.page, b, 'Sent invite', EVENT_DAY)
  await invite(alice.page, b, 'Silent invite', '2027-01-13', { send: false })
  const bobJmap = new Jmap(b)
  await expect.poll(async () => (await bobJmap.eventsTitled('Sent invite')).length).toBe(1)
  // the unsent one would have arrived together with the first: give it the same chance
  expect(await bobJmap.eventsTitled('Silent invite')).toHaveLength(0)
  expect(await new Jmap(a).eventsTitled('Silent invite')).toHaveLength(1)
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  await expect(bob.page.locator('.event-box[data-event="Sent invite"]')).toBeVisible()
  await expect(bob.page.locator('.event-box[data-event="Silent invite"]')).toHaveCount(0)
})

/** Alice invites bob to `title` and waits until it is in his calendar. */
async function invited(
  browser: Parameters<typeof signedIn>[0],
  browserName: string,
  watch: Parameters<typeof signedIn>[4],
  title: string,
) {
  const [a, b] = [await newUser('inva'), await newUser('invb')]
  const alice = await signedIn(browser, browserName, a, WEEK, watch)
  await invite(alice.page, b, title, EVENT_DAY)
  const bobJmap = new Jmap(b)
  await expect.poll(async () => (await bobJmap.eventsTitled(title)).length).toBe(1)
  return { alice, b, bobJmap }
}

test("WM-INV-031: when the organiser moves the event, the invitee's copy moves with it", async ({
  browser,
  browserName,
  watch,
}) => {
  const { alice, b, bobJmap } = await invited(browser, browserName, watch, 'Moving meeting')
  await alice.page.locator('.event-box[data-event="Moving meeting"]').click()
  await alice.page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  const dialog = alice.page.getByRole('dialog', { name: 'Edit event' })
  await dialog.getByLabel('Start time').fill('14:00')
  await dialog.getByLabel('End time').fill('15:00')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(async () => (await bobJmap.eventsTitled('Moving meeting'))[0]?.start).toContain('T14:00:00')
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  await expect(bob.page.locator('.event-box[data-event="Moving meeting"]')).toHaveAttribute(
    'aria-label',
    /14:00 to 15:00/,
  )
})

test("WM-INV-031: when the organiser deletes the event, the invitee's calendar no longer shows it as a live meeting", async ({
  browser,
  browserName,
  watch,
}) => {
  const { alice, b, bobJmap } = await invited(browser, browserName, watch, 'Deleted meeting')
  await alice.page.locator('.event-box[data-event="Deleted meeting"]').click()
  await alice.page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  await alice.page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Delete' }).click()
  await alice.page
    .getByRole('dialog', { name: /^Delete/ })
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(alice.page.locator('.event-box[data-event="Deleted meeting"]')).toHaveCount(0)
  // the server keeps bob's copy with status "cancelled" (RFC 5546 CANCEL)
  await expect
    .poll(async () => (await bobJmap.eventsTitled('Deleted meeting'))[0]?.status ?? 'gone')
    .not.toBe('confirmed')
  const bob = await signedIn(browser, browserName, b, WEEK, watch)
  await expect(bob.page.locator('.calendar[data-status=ready]')).toBeVisible()
  const box = bob.page.locator('.event-box[data-event="Deleted meeting"]')
  await evidence(bob.page, 'w4-book-02')
  const label = (await box.count()) === 0 ? 'removed' : ((await box.getAttribute('aria-label')) ?? '')
  expect(label, 'gone, or marked cancelled').toMatch(/removed|cancel/i)
})

test('WM-INV-001: hostile text in an invitation is shown as text', async ({ page, browserName }) => {
  const m = await mailbox()
  const subject = sub('Hostile invitation')
  const hostile = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>'
  await deliver(m.jmap, {
    subject,
    parts: [request(m, 'inv-001h@example.net', { summary: `T ${hostile}`, location: `L ${hostile}` })],
  })
  await suiteLogin(page, browserName, m.user)
  const card = await openInvite(page, subject)
  await expect(card.getByRole('heading')).toHaveText(`T ${hostile}`)
  await expect(card).toContainText(`L ${hostile}`)
  await expect(card.locator('img, script')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
})
