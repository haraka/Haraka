import { fitsPhone } from '../../webmail/phone.ts'
import { deliver, evidence, expect, ics, Jmap, newUser, openInvite, suiteLogin, test } from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

async function openCard(page: Parameters<typeof suiteLogin>[0], browserName: string, project: string) {
  const user = await newUser('invp')
  const subject = `Phone invitation ${Math.random().toString(36).slice(2, 7)}`
  await deliver(new Jmap(user), {
    subject,
    parts: [
      ics({
        uid: `inv-025-${project}@example.net`,
        start: ';TZID=America/New_York:20271217T090000',
        attendees: [user.username],
        location: 'Room 4 on the second floor of the long-named building',
      }),
    ],
  })
  await suiteLogin(page, browserName, user)
  return openInvite(page, subject)
}

test('WM-INV-025: the invitation card fits a phone, light and dark', async ({ page, browserName }, info) => {
  const card = await openCard(page, browserName, info.project.name)
  await expect(card).toBeVisible()
  await fitsPhone(page, info, 'invitation-card', [])
  const { box, width } = await card.evaluate((el) => ({
    box: el.getBoundingClientRect().toJSON() as { left: number; right: number },
    width: innerWidth,
  }))
  expect(box.left).toBeGreaterThanOrEqual(0)
  expect(box.right).toBeLessThanOrEqual(width)
})

test('WM-INV-025: the Yes, Maybe and No buttons of the card are at least 44 px high on a phone', async ({
  page,
  browserName,
}, info) => {
  test.fail(true, 'BUG w4-book-03: the RSVP buttons of the invitation card are 28 px high on a phone')
  const card = await openCard(page, browserName, info.project.name)
  const rsvp = card.getByRole('group', { name: 'Going?' })
  await rsvp.scrollIntoViewIfNeeded()
  await evidence(page, `w4-book-03-${info.project.name}`)
  for (const name of ['Yes', 'Maybe', 'No']) {
    const box = await rsvp.getByRole('button', { name }).boundingBox()
    expect(Math.min(box?.width ?? 0, box?.height ?? 0), name).toBeGreaterThanOrEqual(44)
  }
})
