import {
  BOB,
  bobCount,
  delivered,
  expect,
  findMail,
  jmap,
  putScript,
  resetFilters,
  sentOn,
  smtp,
  tag,
  test,
} from './flt-support.ts'

test.beforeEach(resetFilters)
test.afterEach(resetFilters)

test('WM-FLT-046: vacation answers a verified sender once per period and an unverified sender never', async () => {
  const away = tag('Away')
  await putScript('away', `require "vacation";\nvacation :days 1 :subject "${away}" "I am away.";\n`, true)
  const first = tag('first from bob')
  const second = tag('second from bob')
  await smtp({ subject: first, from: 'Bob <bob@suite.test>', auth: BOB })
  await delivered(first)
  await expect.poll(() => bobCount(away)).toBe(1)
  await smtp({ subject: second, from: 'Bob <bob@suite.test>', auth: BOB })
  await delivered(second)
  const stranger = tag('from a stranger')
  await smtp({ subject: stranger })
  await delivered(stranger)
  const after = tag('sentinel')
  await smtp({ subject: after, from: 'Bob <bob@suite.test>', auth: BOB })
  await delivered(after)
  expect(await bobCount(away)).toBe(1)
  expect((await sentOn()).filter((m) => m.body.includes(`Subject: ${away}`))).toEqual([])
})

test('WM-FLT-047: reject refuses the message at the end of DATA with a 5xx and keeps it out', async () => {
  await putScript(
    'no',
    'require "reject";\nif header :contains "subject" "reject-token" { reject "No thanks"; }\n',
    true,
  )
  const subject = tag('reject-token')
  const reply = await smtp({ subject })
  expect(reply).toMatch(/^5\d\d /)
  expect(reply).toContain('No thanks')
  const ok = tag('accepted')
  expect(await smtp({ subject: ok })).toMatch(/^250 /)
  await delivered(ok)
  expect(await findMail(subject)).toBeNull()
  expect((await sentOn()).filter((m) => m.body.includes(subject))).toEqual([])
})

test('WM-FLT-048: a raw script sees the masked address a message was sent to', async () => {
  const using = ['https://www.fastmail.com/dev/maskedemail']
  const made = await jmap<{ created?: Record<string, { id: string; email: string }> }>(
    'MaskedEmail/set',
    { create: { m: { state: 'enabled', description: 'Shop audit' } } },
    using,
  )
  const masked = made.created?.m as { id: string; email: string }
  expect(masked.email).toMatch(/@suite\.test$/)
  await putScript(
    'masked',
    `require ["fileinto", "mailbox", "envelope"];\nif envelope :is "to" "${masked.email}" { fileinto :create "Shop"; }\n`,
    true,
  )
  const hit = tag('to the masked address')
  const miss = tag('to the real address')
  await smtp({ subject: hit, to: masked.email, rcpt: masked.email })
  await smtp({ subject: miss })
  expect(await delivered(hit)).toMatchObject({ folders: ['Shop'], keywords: [`$masked.${masked.id}`] })
  expect((await delivered(miss)).folders).toEqual(['INBOX'])
})
