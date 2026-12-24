import { type Browser, expect, type Page, type TestInfo, test } from '@playwright/test'
import { fitsPhone, suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })
test.describe.configure({ mode: 'serial' })

const SHOTS = '/tmp/w-event-video'
const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }

async function newEvent(page: Page, info: TestInfo) {
  if (info.project.name === 'chromium') await page.getByRole('button', { name: 'New event' }).click()
  else {
    await page.locator('.cal-toolbar').getByRole('button', { name: 'Options' }).click()
    await page.getByRole('menuitem', { name: 'New event' }).click()
  }
  return page.getByRole('dialog', { name: 'New event' })
}

async function when(dialog: ReturnType<Page['getByRole']>, title: string, day: string) {
  await dialog.getByLabel('Title').fill(title)
  await dialog.getByLabel('Starts').fill(day)
  await dialog.getByLabel('Start time').fill('10:00')
  await dialog.getByLabel('Ends', { exact: true }).fill(day)
  await dialog.getByLabel('End time').fill('11:00')
}

const hash = (info: TestInfo) =>
  info.project.name === 'chromium' ? '#/calendar/week/2027-08-02' : '#/calendar/week/2027-08-09'
const day = (info: TestInfo) => (info.project.name === 'chromium' ? '2027-08-04' : '2027-08-11')

test('a new event with an invitee has Add video call ticked, until the user decides otherwise', async ({
  page,
  browserName,
}, info) => {
  await suiteLogin(page, browserName, ALICE, hash(info))
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const dialog = await newEvent(page, info)
  const video = dialog.getByRole('checkbox', { name: 'Add video call' })
  await when(dialog, `Video default ${info.project.name}`, day(info))
  await expect(video).not.toBeChecked()
  await page.screenshot({ path: `${SHOTS}/editor-${info.project.name}-no-invitee.png`, fullPage: true })
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await expect(video).toBeChecked()
  await page.screenshot({ path: `${SHOTS}/editor-${info.project.name}-invitee.png`, fullPage: true })
  // the organizer is no invitee, and the default follows the invitees while nobody touched it
  await dialog.getByRole('textbox', { name: 'Participants' }).fill(ALICE.username)
  await expect(video).not.toBeChecked()
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('')
  await expect(video).not.toBeChecked()
  // once the user touches it, the invitees no longer decide
  await video.check()
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await video.uncheck()
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>, carol@example.net')
  await expect(video).not.toBeChecked()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
})

test('saving with the video call on gives the event its link; unticking removes it', async ({
  page,
  browserName,
}, info) => {
  const title = `Video call ${info.project.name}`
  await suiteLogin(page, browserName, ALICE, hash(info))
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const dialog = await newEvent(page, info)
  await when(dialog, title, day(info))
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await expect(dialog.getByRole('checkbox', { name: 'Add video call' })).toBeChecked()
  if (info.project.name !== 'chromium')
    await fitsPhone(page, info, 'event-video-editor', [
      dialog.getByText('Add video call'),
      dialog.getByRole('button', { name: 'Save' }),
    ])
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const box = page.locator(`.event-box[data-event="${title}"]`)
  await box.click()
  await page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit event' })
  const join = edit.getByRole('link', { name: 'Join video call' })
  await expect(join).toHaveAttribute('href', /\/book\/ev\/h\/[\w.-]+$/)
  await expect(edit.getByRole('checkbox', { name: 'Add video call' })).toBeChecked()
  await expect(edit.getByLabel('Description')).toHaveValue(/^Video call: http/)
  await page.screenshot({ path: `${SHOTS}/editor-${info.project.name}-existing-call.png`, fullPage: true })
  const href = (await join.getAttribute('href')) as string
  const guest = new URL(href.replace('/h/', '/j/'), page.url()).href
  // the guest link is alive, though the event is far off
  expect((await fetch(guest, { redirect: 'manual' })).status).toBe(403)
  // the host link leads the signed-in owner to the provider, which is the fake's meet.example; WebKit's session is
  // carried by hand in these tests, so a new page of it is signed out
  if (browserName !== 'webkit') {
    await page.context().route('https://meet.example/**', (route) => route.abort())
    const caller = await page.context().newPage()
    const requested: string[] = []
    caller.on('request', (r) => requested.push(r.url()))
    await caller.goto(href).catch(() => {})
    expect(requested.at(-1)).toMatch(/^https:\/\/meet\.example\/host\//)
    await caller.close()
  }

  await edit.getByRole('checkbox', { name: 'Add video call' }).uncheck()
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(edit).toBeHidden()
  await box.click()
  await page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  await expect(
    page.getByRole('dialog', { name: 'Edit event' }).getByRole('link', { name: 'Join video call' }),
  ).toHaveCount(0)
  await expect(
    page.getByRole('dialog', { name: 'Edit event' }).getByRole('checkbox', { name: 'Add video call' }),
  ).not.toBeChecked()
  expect((await fetch(guest, { redirect: 'manual' })).status).toBe(404)
  await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Cancel' }).click()
})

test('a repeating or all-day event has no video call checkbox', async ({ page, browserName }, info) => {
  await suiteLogin(page, browserName, ALICE, hash(info))
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const dialog = await newEvent(page, info)
  const video = dialog.getByRole('checkbox', { name: 'Add video call' })
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await expect(video).toBeChecked()
  await dialog.getByLabel('Repeat').selectOption('weekly')
  await expect(video).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/editor-${info.project.name}-recurring.png`, fullPage: true })
  await dialog.getByLabel('Repeat').selectOption('none')
  await expect(video).toBeChecked()
  await dialog.getByLabel('All day').check()
  await expect(video).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
})

test('no checkbox while the server offers no video calls', async ({ page, browserName }, info) => {
  test.skip(browserName !== 'chromium', 'the session is answered through page.route')
  await page.route(/\/(?:\.well-known\/jmap|jmap\/session)$/, async (route) => {
    const res = await route.fetch()
    const session = (await res.json()) as { capabilities: Record<string, Record<string, unknown>> }
    const booking = session.capabilities['https://harakamail.com/jmap/booking']
    if (booking) booking.videoCalls = false
    await route.fulfill({ response: res, json: session })
  })
  await suiteLogin(page, browserName, ALICE, hash(info))
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const dialog = await newEvent(page, info)
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await expect(dialog.getByLabel('Description')).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: 'Add video call' })).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/editor-${info.project.name}-no-provider.png`, fullPage: true })
})

async function signIn(browser: Browser, user: { username: string; password: string }, at: string): Promise<Page> {
  const page = await (await browser.newContext({ timezoneId: 'Europe/London', locale: 'en-GB' })).newPage()
  await page.goto(`/webmail/${at}`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  return page
}

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

/** Puts an invitation for Bob in his inbox, as the mail of an invitation from the organizer's server arrives. */
async function deliverInvitation(subject: string, guest: string): Promise<void> {
  const base = process.env.WEBMAIL_SUITE_URL as string
  const authorization = `Basic ${Buffer.from(`${BOB.username}:${BOB.password}`).toString('base64')}`
  const jmap = async (calls: unknown[]) => {
    const res = await fetch(`${base}/jmap/api`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: calls,
      }),
    })
    return ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses
  }
  const session = (await (await fetch(`${base}/jmap/session`, { headers: { authorization } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//e2e//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:invitation-with-call@suite.test',
    'DTSTAMP:20270801T000000Z',
    'DTSTART:20270805T100000Z',
    'DTEND:20270805T110000Z',
    `SUMMARY:${subject}`,
    'ORGANIZER:mailto:alice@suite.test',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@suite.test',
    `CONFERENCE;VALUE=URI;FEATURE=VIDEO;JSID=video:${guest}`,
    'SEQUENCE:0',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
  const uploaded = (await (
    await fetch(`${base}/jmap/upload/${accountId}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'text/calendar' },
      body: ics,
    })
  ).json()) as { blobId: string }
  const [, boxes] = (await jmap([['Mailbox/get', { accountId, properties: ['role'] }, 'm']]))[0] as [
    string,
    Json,
    string,
  ]
  const inbox = (boxes.list as { id: string; role: string | null }[]).find((m) => m.role === 'inbox')?.id as string
  const [name, res] = (
    await jmap([
      [
        'Email/set',
        {
          accountId,
          create: {
            m: {
              mailboxIds: { [inbox]: true },
              from: [{ name: 'Alice Example', email: ALICE.username }],
              to: [{ email: BOB.username }],
              subject: `Invitation: ${subject}`,
              textBody: [{ partId: 't', type: 'text/plain' }],
              bodyValues: { t: { value: `${subject}.` } },
              attachments: [
                { blobId: uploaded.blobId, type: 'text/calendar', name: 'invite.ics', disposition: 'attachment' },
              ],
            },
          },
        },
        's',
      ],
    ])
  )[0] as [string, Json, string]
  if (name !== 'Email/set' || !res.created?.m) throw new Error(`delivery failed: ${JSON.stringify(res)}`)
}

test('the invitee gets the guest link in the calendar and in the invitation', async ({ browser }, info) => {
  test.skip(info.project.name !== 'chromium', 'the invitee reads the mail on a desktop')
  const title = 'Invited to a call'
  const alice = await signIn(browser, ALICE, '#/calendar/week/2027-08-02')
  await alice.getByRole('button', { name: 'New event' }).click()
  const dialog = alice.getByRole('dialog', { name: 'New event' })
  await when(dialog, title, '2027-08-04')
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(alice.locator(`.event-box[data-event="${title}"]`)).toBeVisible()
  await alice.context().close()
  const bob = await signIn(browser, BOB, '#/calendar/week/2027-08-02')
  const copy = bob.locator(`.event-box[data-event="${title}"]`)
  await expect(copy).toHaveCount(1)
  await copy.click()
  const join = bob.locator('.event-popover').getByRole('link', { name: 'Join video call' })
  await expect(join).toHaveAttribute('href', /\/book\/ev\/j\/[\w.-]+$/)
  const guest = (await join.getAttribute('href')) as string
  await bob.keyboard.press('Escape')

  await deliverInvitation(title, guest)
  await bob.goto('/webmail/#/')
  await bob.getByLabel('Search mail').fill(`subject:"Invitation: ${title}"`)
  await bob
    .locator('.row', { hasText: `Invitation: ${title}` })
    .first()
    .click()
  const invite = bob.getByRole('region', { name: 'Invitation' })
  await expect(invite.getByRole('heading', { name: title })).toBeVisible()
  const call = invite.getByRole('link', { name: 'Join video call' })
  await expect(call).toHaveAttribute('href', guest)
  await expect(call).toHaveAttribute('target', '_blank')
  await expect(call).toHaveAttribute('rel', /noopener/)
  await bob.screenshot({ path: `${SHOTS}/invitation-${info.project.name}.png`, fullPage: true })
  await bob.context().close()
})
