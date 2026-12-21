import { expect, type Page, test } from '@playwright/test'
import { fitsPhone, suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })
test.describe.configure({ mode: 'serial' })

const SHOTS = '/tmp/w-cal-join-links'
const TEAMS = 'https://teams.microsoft.com/meet/2740594877618767?p=AVJX2qVQQIovssbJyv'
const LOOKALIKE = 'https://teams.microsoft.com.evil.example/meet/1'
const DAYS: Record<string, string> = { chromium: '2027-10-04', iphone: '2027-10-11', android: '2027-10-18' }

async function create(
  page: Page,
  isPhone: boolean,
  event: { title: string; day: string; time: string; location: string; description: string },
): Promise<void> {
  if (isPhone) {
    await page.locator('.cal-toolbar').getByRole('button', { name: 'Options' }).click()
    await page.getByRole('menuitem', { name: 'New event' }).click()
  } else await page.getByRole('button', { name: 'New event' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').fill(event.title)
  await dialog.getByLabel('Starts').fill(event.day)
  await dialog.getByLabel('Start time').fill(event.time)
  await dialog.getByLabel('Ends', { exact: true }).fill(event.day)
  await dialog.getByLabel('End time').fill(`${Number(event.time.slice(0, 2)) + 1}:00`)
  await dialog.getByLabel('Location').fill(event.location)
  await dialog.getByLabel('Description').fill(event.description)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
}

test('an event invited from Teams offers its join link, links its text and shows its description', async ({
  page,
  browserName,
}, info) => {
  const project = info.project.name
  const isPhone = project !== 'chromium'
  const day = DAYS[project] as string
  const teams = `Teams call ${project}`
  const plain = `Plain links ${project}`
  await suiteLogin(page, browserName, ALICE, `#/calendar/day/${day}`)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()

  await create(page, isPhone, {
    title: teams,
    day,
    time: '10:00',
    location: 'Microsoft Teams Meeting',
    description: [
      'Microsoft Teams meeting',
      `Join: ${TEAMS}`,
      'Meeting ID: 274 059 487 761 87',
      '<b>not bold</b> <img src=x onerror=document.title=1>',
    ].join('\n'),
  })
  await create(page, isPhone, {
    title: plain,
    day,
    time: '13:00',
    location: 'Room 4, map: https://example.org/map?floor=2.',
    description: `Dial in via ${LOOKALIKE}, see (mailto:a@example.org) and javascript:alert(1)`,
  })
  await page.goto(`/webmail/#/calendar/day/${day}`)

  await page.locator(`.event-box[data-event="${teams}"]`).click()
  const popover = page.getByRole('dialog', { name: teams })
  const join = popover.getByRole('link', { name: 'Join Microsoft Teams meeting' })
  await expect(join).toHaveAttribute('href', TEAMS)
  await expect(join).toHaveAttribute('target', '_blank')
  await expect(join).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(popover.getByText('Microsoft Teams Meeting', { exact: true })).toBeVisible()
  const description = popover.locator('.popover-description')
  await expect(description).toContainText('Meeting ID: 274 059 487 761 87')
  await expect(description.getByRole('link')).toHaveAttribute('href', TEAMS)
  await expect(description.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer nofollow')
  await expect(description).toContainText('<b>not bold</b> <img src=x onerror=document.title=1>')
  await expect(popover.locator('b, img')).toHaveCount(0)
  expect(await page.title()).not.toBe('1')
  if (isPhone) await fitsPhone(page, info, 'join-popover', [join, popover.getByRole('button', { name: 'Edit' })])
  await page.screenshot({ path: `${SHOTS}/popover-teams-${project}.png` })

  await popover.getByRole('button', { name: 'Edit' }).click()
  const editor = page.getByRole('dialog', { name: 'Edit event' })
  await expect(editor.getByRole('link', { name: 'Join Microsoft Teams meeting' })).toHaveAttribute('href', TEAMS)
  await expect(editor.getByLabel('Description')).toHaveValue(/Meeting ID/)
  await page.screenshot({ path: `${SHOTS}/editor-teams-${project}.png` })
  await editor.getByRole('button', { name: 'Cancel' }).click()

  await page.locator(`.event-box[data-event="${plain}"]`).click()
  const other = page.getByRole('dialog', { name: plain })
  await expect(other.getByRole('link', { name: /^Join/ })).toHaveCount(0)
  const mapLink = other.locator('.popover-location').getByRole('link')
  await expect(mapLink).toHaveText('https://example.org/map?floor=2')
  await expect(mapLink).toHaveAttribute('href', 'https://example.org/map?floor=2')
  await expect(mapLink).toHaveAttribute('target', '_blank')
  await expect(mapLink).toHaveAttribute('rel', 'noopener noreferrer nofollow')
  const dial = other.locator('.popover-description')
  await expect(dial).toContainText('mailto:a@example.org')
  await expect(dial.getByRole('link')).toHaveCount(1)
  await expect(dial.getByRole('link')).toHaveAttribute('href', LOOKALIKE)
  await page.screenshot({ path: `${SHOTS}/popover-plain-${project}.png` })
  await other.getByRole('button', { name: 'Edit' }).click()
  const editorPlain = page.getByRole('dialog', { name: 'Edit event' })
  await expect(editorPlain.getByRole('link', { name: /^Join/ })).toHaveCount(0)
  await editorPlain.getByRole('button', { name: 'Cancel' }).click()
})
