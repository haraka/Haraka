import { expect, publishAll, route53Domain, test } from './fixtures.ts'

// The CA's resolvers see a name only once DNS shows it: the second resolver of the DNS check plays them.
test.use({ auditOptions: { acme: true, ipv4: ['203.0.114.7'], resolvers: true, label: 'c1-cert' } })

const RESOLVER = '172.31.0.2'
const hosts = (domain: string) => ['mta-sts', 'autoconfig', 'autodiscover'].map((label) => `${label}.${domain}`)
const row = (wait: import('@playwright/test').Locator, name: string) => wait.locator(`tr[data-certificate="${name}"]`)

async function hide(suiteUrl: string, names: readonly string[]): Promise<void> {
  const res = await fetch(`${suiteUrl}/__test/dns/hold`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ names, resolver: RESOLVER, ttl: 300 }),
  })
  expect(res.ok).toBe(true)
}

const newOrders = (suite: { acme?: { seen: readonly { route: string }[] } }) =>
  suite.acme?.seen.filter((s) => s.route === 'newOrder').length ?? 0

test('AD-CERT-010: a domain whose client hosts are not in DNS has no order, however often it is checked', async ({
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  await expect.poll(async () => (await operator.onboard.certificates()).orders.length).toBeGreaterThan(0)
  await expect
    .poll(async () => (await operator.onboard.certificates()).orders.every((o) => o.status !== 'pending'))
    .toBe(true)
  const before = newOrders(suite)
  for (let i = 0; i < 5; i++) await operator.onboard.doctor(domain)
  expect(newOrders(suite)).toBe(before)
  expect((await operator.onboard.hostCertificates(domain)).names).toEqual(
    hosts(domain).map((name) => ({ name, status: 'waiting' })),
  )
})

test('AD-CERT-011: the publish wait says Waiting for DNS while a resolver cannot see the names, then Ordering, then Issued', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  await hide(suite.url, hosts(domain))
  const wait = await publishAll(page, domain)
  for (const name of hosts(domain)) {
    await expect(row(wait, name)).toHaveAttribute('data-state', 'waiting')
    await expect(row(wait, name).getByText('Waiting for DNS', { exact: true })).toBeVisible()
  }
  await expect(row(wait, hosts(domain)[0] as string).getByText('Failed')).toHaveCount(0)
  const before = newOrders(suite)
  expect(await operator.onboard.hostCertificates(domain).then((c) => c.names.map((n) => n.status))).toEqual([
    'waiting',
    'waiting',
    'waiting',
  ])
  expect(newOrders(suite)).toBe(before)

  // the CA takes a few seconds, so that a check sees the order running
  if (suite.acme) {
    suite.acme.faults.processingPolls = 4
    suite.acme.faults.retryAfter = '1'
  }
  expect((await fetch(`${suite.url}/__test/dns/hold`, { method: 'DELETE' })).ok).toBe(true)
  for (const name of hosts(domain))
    await expect(row(wait, name)).toHaveAttribute('data-state', 'ordering', { timeout: 45_000 })
  await expect(row(wait, hosts(domain)[0] as string).getByText('Ordering…', { exact: true })).toBeVisible()
  for (const name of hosts(domain))
    await expect(row(wait, name)).toHaveAttribute('data-state', 'issued', { timeout: 60_000 })
  await expect(wait).toContainText('Every record is published and visible')
  expect(newOrders(suite)).toBe(before + 1)
})

for (const [id, problem, status, sentence] of [
  ['AD-CERT-012', 'dns', 400, /The name is not in DNS yet/],
  [
    'AD-CERT-013',
    'rateLimited',
    429,
    /Let.s Encrypt is limiting requests\. Try again after \d{4}-\d\d-\d\d \d\d:\d\d UTC/,
  ],
] as const)
  test(`${id}: a ${problem} failure shows a sentence in plain words, the CA's text under Details, and no second order`, async ({
    page,
    operator,
    suite,
  }) => {
    const domain = await route53Domain(suite, operator)
    suite.acme?.faults.failures.push({
      route: 'newOrder',
      status,
      type: `urn:ietf:params:acme:error:${problem}`,
      retryAfter: '3600',
    })
    const wait = await publishAll(page, domain)
    const first = row(wait, hosts(domain)[0] as string)
    await expect(first).toHaveAttribute('data-state', 'failed', { timeout: 30_000 })
    await expect(first).toContainText(sentence)
    await expect(first.getByText('urn:ietf:params:acme:error', { exact: false })).toBeHidden()
    await first.getByText('Details', { exact: true }).click()
    await expect(first.getByText(`urn:ietf:params:acme:error:${problem}`, { exact: false })).toBeVisible()
    if (problem !== 'rateLimited') await expect(first).toContainText('The server tries again at')

    // the failed names wait for their next attempt: more checks start no order
    const before = newOrders(suite)
    for (let i = 0; i < 3; i++) await operator.onboard.doctor(domain)
    expect(newOrders(suite)).toBe(before)
    expect((await operator.onboard.hostCertificates(domain)).names.map((n) => n.status)).toEqual([
      'failed',
      'failed',
      'failed',
    ])
  })
