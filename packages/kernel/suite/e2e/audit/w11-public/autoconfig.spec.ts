import { expect, test } from './fixtures.ts'

const OUTLOOK = 'http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a'
const pox = (email: string, schema = OUTLOOK) =>
  `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>${email}</EMailAddress><AcceptableResponseSchema>${schema}</AcceptableResponseSchema></Request></Autodiscover>`

test.describe('WM-PUB-048: Mozilla autoconfig', () => {
  test('answers with the servers of the domain, from the address or from the host name', async ({ request }) => {
    const byAddress = await request.get('/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=alice@suite.test')
    expect(byAddress.status()).toBe(200)
    expect(byAddress.headers()['content-type']).toBe('application/xml; charset=utf-8')
    const xml = await byAddress.text()
    expect(xml).toContain('<clientConfig version="1.1">')
    expect(xml).toContain('<domain>suite.test</domain>')
    expect(xml).toMatch(
      /<incomingServer type="imap">\s*<hostname>mail\.suite\.test<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL<\/socketType>/,
    )
    expect(xml).toMatch(/<incomingServer type="pop3">\s*<hostname>mail\.suite\.test<\/hostname>\s*<port>995<\/port>/)
    expect(xml).toMatch(
      /<outgoingServer type="smtp">\s*<hostname>mail\.suite\.test<\/hostname>\s*<port>465<\/port>\s*<socketType>SSL<\/socketType>/,
    )
    expect(xml).toMatch(/<port>587<\/port>\s*<socketType>STARTTLS<\/socketType>/)
    expect(xml).toContain('<username>%EMAILADDRESS%</username>')

    const byHost = await request.get('/mail/config-v1.1.xml', { headers: { host: 'autoconfig.suite.test' } })
    expect(byHost.status()).toBe(200)
    expect(await byHost.text()).toBe(xml)
  })

  test('an unknown domain is 404, and only GET is allowed', async ({ request }) => {
    for (const url of [
      '/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=alice@nowhere.example',
      '/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=not-an-address',
    ])
      expect((await request.get(url)).status(), url).toBe(404)
    expect(
      (await request.get('/mail/config-v1.1.xml', { headers: { host: 'autoconfig.nowhere.example' } })).status(),
    ).toBe(404)
    const post = await request.post('/mail/config-v1.1.xml?emailaddress=alice@suite.test')
    expect(post.status()).toBe(405)
    expect(post.headers().allow).toBe('GET')
  })
})

test.describe('WM-PUB-049: Outlook Autodiscover', () => {
  test('a POX request gets the account settings', async ({ request }) => {
    const res = await request.post('/autodiscover/autodiscover.xml', {
      headers: { 'content-type': 'text/xml' },
      data: pox('alice@suite.test'),
    })
    expect(res.status()).toBe(200)
    const xml = await res.text()
    expect(xml).toContain('<LoginName>alice@suite.test</LoginName>')
    expect(xml).toMatch(/<Type>IMAP<\/Type>\s*<Server>mail\.suite\.test<\/Server>\s*<Port>993<\/Port>/)
    expect(xml).toMatch(/<Type>SMTP<\/Type>\s*<Server>mail\.suite\.test<\/Server>\s*<Port>465<\/Port>/)
    for (const path of ['/Autodiscover/Autodiscover.xml', '/AutoDiscover/AutoDiscover.xml'])
      expect((await request.post(path, { data: pox('alice@suite.test') })).status(), path).toBe(200)
  })

  test('a GET, another schema, an unknown domain and a body over the limit are errors', async ({ request }) => {
    expect(await (await request.get('/autodiscover/autodiscover.xml')).text()).toContain('<ErrorCode>600</ErrorCode>')
    const schema = await request.post('/autodiscover/autodiscover.xml', {
      data: pox(
        'alice@suite.test',
        'http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006',
      ),
    })
    expect(await schema.text()).toContain('<ErrorCode>601</ErrorCode>')
    const unknown = await request.post('/autodiscover/autodiscover.xml', { data: pox('alice@nowhere.example') })
    expect(await unknown.text()).toContain('<ErrorCode>600</ErrorCode>')
    const big = await request.post('/autodiscover/autodiscover.xml', {
      data: `${pox('alice@suite.test')}${' '.repeat(70_000)}`,
    })
    expect(big.status()).toBe(413)
    const put = await request.put('/autodiscover/autodiscover.xml', { data: '' })
    expect(put.status()).toBe(405)
    expect(put.headers().allow).toBe('GET, POST')
  })

  test('the JSON form names the protocol and the XML URL, and refuses another protocol', async ({ request }) => {
    const ok = await request.get('/autodiscover/autodiscover.json/v1.0/alice@suite.test?Protocol=AutodiscoverV1')
    expect(ok.status()).toBe(200)
    expect(await ok.json()).toEqual({
      Protocol: 'AutodiscoverV1',
      Url: 'https://mail.suite.test/autodiscover/autodiscover.xml',
    })
    const other = await request.get('/autodiscover/autodiscover.json/v1.0/alice@suite.test?Protocol=ActiveSync')
    expect(other.status()).toBe(400)
    expect(await other.json()).toMatchObject({ ErrorCode: 'InvalidProtocol' })
    expect(
      (
        await request.get('/autodiscover/autodiscover.json/v1.0/alice@nowhere.example?Protocol=AutodiscoverV1')
      ).status(),
    ).toBe(404)
  })
})

test('WM-PUB-050: the MTA-STS policy is plain text for the domain’s mta-sts host, and 404 for another', async ({
  request,
}) => {
  const res = await request.get('/.well-known/mta-sts.txt', { headers: { host: 'mta-sts.suite.test' } })
  expect(res.status()).toBe(200)
  expect(res.headers()['content-type']).toBe('text/plain; charset=utf-8')
  // RFC 8461 §3.2: lines end in CRLF
  expect(await res.text()).toBe('version: STSv1\r\nmode: enforce\r\nmx: mail.suite.test\r\nmax_age: 604800\r\n')
  expect(
    (await request.get('/.well-known/mta-sts.txt', { headers: { host: 'mta-sts.nowhere.example' } })).status(),
  ).toBe(404)
  const post = await request.post('/.well-known/mta-sts.txt', { headers: { host: 'mta-sts.suite.test' } })
  expect(post.status()).toBe(405)
})

test.describe('WM-PUB-051: Apple profile', () => {
  const profileText = async (res: { body(): Promise<Buffer> }) => (await res.body()).toString('latin1')

  test('is an attachment named for the domain with mail, calendar and contacts accounts', async ({ request }) => {
    const res = await request.get('/mobileconfig?email=alice@suite.test')
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toBe('application/x-apple-aspen-config')
    expect(res.headers()['content-disposition']).toBe('attachment; filename="suite.test.mobileconfig"')
    expect(res.headers()['content-language']).toBe('en')
    const text = await profileText(res)
    // the suite has a certificate for its host, so the profile is wrapped in a CMS signature (a DER SEQUENCE first)
    expect((await res.body())[0]).toBe(0x30)
    const plist = /<\?xml[\s\S]*<\/plist>/.exec(text)?.[0] ?? ''
    expect(plist).toContain('<string>com.apple.mail.managed</string>')
    expect(plist).toContain('<string>alice@suite.test</string>')
    expect(plist).toContain('<string>mail.suite.test</string>')
    expect(plist).toContain('<string>Suite calendars</string>')
    expect(plist).toContain('<string>Suite contacts</string>')
  })

  test('follows the page language and refuses an unknown domain', async ({ request }) => {
    const french = await request.get('/mobileconfig?email=alice@suite.test', {
      headers: { 'accept-language': 'fr-CA' },
    })
    expect(french.headers()['content-language']).toBe('fr-CA')
    const plist = /<\?xml[\s\S]*<\/plist>/.exec(await profileText(french))?.[0] ?? ''
    expect(plist).not.toContain('Suite calendars')
    expect(plist).toContain('<string>Suite (calendriers)</string>')
    expect(plist).toContain('<string>Suite (contacts)</string>')
    expect((await request.get('/mobileconfig?email=alice@nowhere.example')).status()).toBe(404)
    expect((await request.get('/mobileconfig')).status()).toBe(404)
    expect((await request.post('/mobileconfig?email=alice@suite.test')).status()).toBe(405)
  })
})
