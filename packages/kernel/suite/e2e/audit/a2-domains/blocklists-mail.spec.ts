import { expect, mailOf, OPERATOR, test } from './fixtures.ts'
import { ADDRESS, ZEN, ZEN_REMOVAL, listings, options } from './support/blocklist.ts'

test.use({ auditOptions: { ...options, extraServices: ['jmap'], label: 'mail' } })

test('AD-BLK-010: a listing found by a check is mailed to the operator, naming the address, the list, the answer and where to ask for removal', async ({
  suite,
  operator,
}) => {
  await listings(suite)
  expect(await mailOf(suite, OPERATOR)).toEqual([])
  expect((await operator.raw('POST', '/onboard/blocklists/check')).status).toBe(200)
  await expect.poll(async () => (await mailOf(suite, OPERATOR)).length).toBe(1)
  const [mail] = await mailOf(suite, OPERATOR)
  expect(mail?.subject).toBe(`[mail.admin.test] ${ADDRESS} is listed on ${ZEN}`)
  expect(mail?.from).toBe('MAILER-DAEMON@mail.admin.test')
  expect(mail?.to).toEqual([OPERATOR.username])
  expect(mail?.text).toContain(`LISTED: ${ADDRESS} on ${ZEN}`)
  expect(mail?.text).toContain('127.0.0.2: SBL')
  expect(mail?.text).toContain(`Removal: ${ZEN_REMOVAL}`)
  // the one address that could not be checked is no listing: no second mail
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(await mailOf(suite, OPERATOR)).toHaveLength(1)
})
