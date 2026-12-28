import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type AuthService, createAuthService, OAuthServer } from '#auth'
import { createConfigLoader } from '@haraka/config/schema'
import { type AccountId, kvServiceRef, type PrincipalId, ServiceRegistry, type TenantId } from 'haraka/core'
import { createMemoryKv, type MemoryKv } from 'haraka/ban'
import type { Locale } from 'haraka/i18n'
import { type AccountLanguages, createLanguageOf } from '../../src/i18n-server.ts'
import { SCOPES } from '../../src/mcp/tools.ts'
import { testLog } from './support.ts'

const BASE = 'https://mail.example.com'
const REDIRECT = 'http://127.0.0.1:33418/callback'
const NB = '\u00a0'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-oauth-language-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')

describe('OAuth pages in the language of the visitor', () => {
  let svc: AuthService
  let withLanguages: OAuthServer
  const kv: MemoryKv = createMemoryKv({ now: Date.now, monotonic: Date.now })
  after(() => kv.close())
  const settings = new Map<string, '' | Locale>()
  const accounts: AccountLanguages = {
    read: async (account) => settings.get(account) ?? '',
    write: async (account, language) => void settings.set(account, language),
  }
  let serverDefault = 'en'
  let clientId = ''

  /** The longest-prefix mount, as the shared HTTP listener picks it. */
  const send = (request: Request) => {
    const p = new URL(request.url).pathname
    const mount = svc.http
      .filter((m) => p === m.prefix || p.startsWith(`${m.prefix}/`))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0]
    assert.ok(mount, `no mount for ${p}`)
    return mount.handle(request, undefined, { ip: '192.0.2.1', secure: true })
  }
  const login = async (username: string, password: string) => {
    const r = await send(
      new Request(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({ username, password }),
      }),
    )
    assert.equal(r.status, 200)
    return (r.headers.get('set-cookie') ?? '').split(';')[0] as string
  }
  const authorizeUrl = (extra: Record<string, string> = {}) =>
    `${BASE}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${BASE}/mcp`,
      scope: 'mail:read mail:send admin',
      ...extra,
    })}`
  /** The page the plain service shows: it follows the request alone. */
  const plain = (extra: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    send(new Request(authorizeUrl(extra), { headers }))
  /** The page of a server that knows the signed-in person's setting. */
  const known = (extra: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    withLanguages.handle(new Request(authorizeUrl(extra), { headers }), undefined, { ip: '192.0.2.1', secure: true })
  const post = (body: Record<string, string | string[]>, headers: Record<string, string>) => {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(body)) for (const x of [v].flat()) params.append(k, x)
    return withLanguages.handle(
      new Request(`${BASE}/oauth/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, ...headers },
        body: params.toString(),
      }),
      undefined,
      { ip: '192.0.2.1', secure: true },
    )
  }

  before(async () => {
    const { log } = testLog()
    const config = createConfigLoader(
      {
        kind: 'objects',
        objects: {
          auth: {
            main: { scrypt_cost: 10, scram_iterations: 4096 },
            bootstrap: { operator: 'root@example.com', password: 'operator-password' },
          },
        },
        env: false,
      },
      log,
    )
    const services = new ServiceRegistry()
    services.provide(kvServiceRef, kv)
    svc = await createAuthService(
      { config, log, services, ownHost: async (host) => host === 'mail.example.com' },
      { cwd: tmp, now: Date.now },
    )
    await svc.start()
    const admin = svc.directory.admin
    assert.ok(admin)
    for (const [name, account] of [
      ['claire@example.com', 'acc-claire'],
      ['alain@example.com', 'acc-alain'],
    ] as const) {
      const person = await admin.upsertPrincipal({
        kind: 'individual',
        name,
        tenant: null as TenantId | null,
        account: account as AccountId,
        emails: [name],
        disabled: false,
      })
      await admin.setPassword(person.id, 'password-for-tests')
    }
    settings.set('acc-claire', 'fr-CA')
    settings.set('acc-alain', 'en')
    const resource = {
      path: '/mcp',
      name: 'Haraka MCP',
      scopes: { 'mail:read': SCOPES['mail:read'], 'mail:send': SCOPES['mail:send'], admin: SCOPES.admin },
      sensitive: ['mail:send', 'admin'],
      defaultScopes: ['mail:read'],
      history: true,
      allowScope: (p: { roles?: readonly string[] }, s: string) =>
        s !== 'admin' || (p.roles?.includes('operator') ?? false),
    }
    svc.oauth?.registerResource(resource)
    const languageOf = createLanguageOf({
      serverDefault: () => serverDefault,
      principal: (id: PrincipalId, signal) =>
        svc.directory
          .principal(id, signal)
          .then((p) => (p ? { id: p.id, account: p.account, emails: p.emails, name: p.name } : null)),
      principalOfAccount: async () => null,
      accounts: () => accounts,
    })
    withLanguages = new OAuthServer({
      kv,
      webAuth: svc.webAuth,
      directory: svc.directory,
      log,
      ownHost: async (host) => host === 'mail.example.com',
      language: () => languageOf,
      accessTtlSeconds: 600,
      refreshTtlSeconds: 6000,
      dynamicRegistration: true,
      clientMetadataDocuments: false,
    })
    withLanguages.registerResource(resource)
    const registered = await send(
      new Request(`${BASE}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [REDIRECT], application_type: 'native' }),
      }),
    )
    clientId = ((await registered.json()) as { client_id: string }).client_id
  })
  after(() => svc.close())

  describe('the sign-in step', () => {
    it('is English for a visitor who asked for nothing', async () => {
      const res = await plain()
      const html = await res.text()
      assert.match(html, /<html lang="en">/)
      assert.match(html, /<h1>Sign in to mail\.example\.com mail<\/h1>/)
      assert.equal(res.headers.get('content-language'), 'en')
      assert.equal(res.headers.get('vary'), 'Accept-Language')
    })

    it('follows Accept-Language, with the site named after the host and the application in bold', async () => {
      const res = await plain({}, { 'accept-language': 'fr-CA,fr;q=0.9,en;q=0.5', host: 'mail.example.com' })
      const html = await res.text()
      assert.match(html, /<html lang="fr-CA">/)
      assert.match(html, /<title>Connexion<\/title>/)
      assert.match(html, /<h1>Connexion à mail\.example\.com courriel<\/h1>/)
      assert.match(html, /<p>pour autoriser <b>Test Client<\/b>\.<\/p>/)
      assert.match(html, /<label>Adresse courriel<input/)
      assert.match(html, /<label>Mot de passe<input/)
      assert.match(html, /<button class="allow">Se connecter<\/button>/)
      assert.equal(res.headers.get('content-language'), 'fr-CA')
      assert.equal(res.status, 200)
    })

    it('gives the browser the French messages of the inline script, with the hint, and no catalog', async () => {
      const html = await (await plain({}, { 'accept-language': 'fr' })).text()
      const script = /<script nonce="[^"]+">(.*?)<\/script>/s.exec(html)?.[1] ?? ''
      const messages = JSON.parse(/s=(\{.*?\});/s.exec(script)?.[1] ?? '{}') as Record<string, string>
      const hint =
        'Vérifiez votre mot de passe. Après de nombreuses tentatives échouées, la connexion est suspendue pendant quelques minutes.'
      assert.deepEqual(messages, {
        code: 'Saisissez le code de votre application d’authentification.',
        tooMany: `Trop de tentatives; réessayez plus tard. ${hint}`,
        credentials: `Nom d’utilisateur ou mot de passe incorrect. ${hint}`,
        passkey: 'Cette clé d’accès n’a pas été acceptée.',
        noPasskey: 'Aucune clé d’accès n’a été choisie.',
      })
      assert.doesNotMatch(script, /Wrong username|Too many attempts|Enter the code|not accepted|No passkey/)
    })

    it('puts ?lang= before Accept-Language, and any French tag is Canadian French', async () => {
      assert.match(await (await plain({ lang: 'en' }, { 'accept-language': 'fr-CA' })).text(), /<h1>Sign in to /)
      assert.match(await (await plain({ lang: 'fr-FR' }, { 'accept-language': 'en' })).text(), /<h1>Connexion à /)
      assert.match(await (await plain({}, { 'accept-language': 'de, fr;q=0.5' })).text(), /<h1>Connexion à /)
      assert.match(await (await plain({}, { 'accept-language': 'de' })).text(), /<h1>Sign in to /)
    })

    it('brackets every text in the pseudo-language, and leaves the application and site names', async () => {
      const res = await plain({ lang: 'en-XA' })
      const html = await res.text()
      assert.match(html, /<html lang="en-XA">/)
      assert.match(html, /<h1>\[.*mail\.example\.com.*\]<\/h1>/)
      assert.match(html, /<b>Test Client<\/b>/)
      assert.match(html, /<button class="allow">\[[^\]]+\]<\/button>/)
      assert.equal(res.headers.get('content-language'), 'en')
    })
  })

  describe('the consent step', () => {
    let claire: string
    let alain: string
    before(async () => {
      claire = await login('claire@example.com', 'password-for-tests')
      alain = await login('alain@example.com', 'password-for-tests')
    })

    it('uses the signed-in person’s own setting over Accept-Language', async () => {
      const res = await known({}, { cookie: claire, 'accept-language': 'en' })
      const html = await res.text()
      assert.equal(res.status, 200, html)
      assert.match(html, /<html lang="fr-CA">/)
      assert.match(html, /<h1>Test Client souhaite utiliser mail\.example\.com courriel<\/h1>/)
      assert.match(html, /<p>Connexion avec le compte <b>claire@example\.com<\/b>\./)
      assert.match(html, /Elle vous renvoie ensuite vers <b>127\.0\.0\.1:33418<\/b>\./)
      assert.match(html, /<button class="deny" name="decision" value="deny">Refuser<\/button>/)
      assert.match(html, /<button class="allow" name="decision" value="allow">Autoriser<\/button>/)
      assert.equal(res.headers.get('content-language'), 'fr-CA')
    })

    it('says each scope in French, the unticked ones with their warning, and the unavailable ones', async () => {
      const html = await (await known({}, { cookie: claire })).text()
      assert.match(html, /value="mail:read" checked> Lire et rechercher vos courriels <small>\(mail:read\)<\/small>/)
      assert.match(
        html,
        /value="mail:send" > Envoyer des courriels en votre nom <small>\(mail:send\)<\/small> <span class="warn">— accordé seulement si vous cochez la case<\/span>/,
      )
      assert.match(html, new RegExp(`<p class="warn">Accès qui ne vous sont pas offerts${NB}: admin</p>`))
      assert.match(html, /Vous pouvez la déconnecter à tout moment dans vos paramètres\./)
    })

    it('asks for the history in French', async () => {
      const html = await (await known({}, { cookie: claire })).text()
      assert.match(html, /<label>Quelle période de l’historique peut-elle voir\?<select name="history">/)
      const options = [...html.matchAll(/<option value="([^"]+)"( selected)?>([^<]+)</g)].map((m) => [
        m[1],
        !!m[2],
        m[3],
      ])
      assert.deepEqual(options, [
        ['7', false, '7 derniers jours'],
        ['30', false, '30 derniers jours'],
        ['90', true, '90 derniers jours'],
        ['365', false, 'Dernière année'],
        ['all', false, 'Tout'],
      ])
    })

    it('stays English for a person whose setting is English, whatever the browser asks', async () => {
      const html = await (await known({}, { cookie: alain, 'accept-language': 'fr-CA' })).text()
      assert.match(html, /<html lang="en">/)
      assert.match(html, /<h1>Test Client wants to use mail\.example\.com mail<\/h1>/)
      assert.match(html, /> Read and search your mail </)
    })

    it('takes ?lang= before the person’s setting, but not an unsupported one', async () => {
      assert.match(await (await known({ lang: 'en' }, { cookie: claire })).text(), /<h1>Test Client wants to use /)
      assert.match(await (await known({ lang: 'fr' }, { cookie: alain })).text(), /<h1>Test Client souhaite utiliser /)
      assert.match(await (await known({ lang: 'de' }, { cookie: claire })).text(), /<h1>Test Client souhaite utiliser /)
    })

    it('falls back to the domain and server default for a person with no setting', async () => {
      settings.set('acc-alain', '')
      serverDefault = 'fr-CA'
      try {
        assert.match(
          await (await known({}, { cookie: alain, 'accept-language': 'en' })).text(),
          /<h1>Test Client souhaite/,
        )
      } finally {
        serverDefault = 'en'
        settings.set('acc-alain', 'en')
      }
    })

    it('says a refusal after the form in the person’s language', async () => {
      const page = await (await known({}, { cookie: claire })).text()
      const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)?.[1] as string
      const form = { pending: field('pending'), csrf: field('csrf'), decision: 'allow', scope: 'mail:read' }
      // a resource that asks for a history needs a choice of it
      const noHistory = await post(form, { cookie: claire })
      assert.equal(noHistory.status, 400)
      assert.match(
        await noHistory.text(),
        /<h1>Impossible d’autoriser cette application<\/h1><p class="err">Choisissez la période de courriels que l’application peut voir\.<\/p>/,
      )
      const gone = await post({ ...form, history: '90' }, { cookie: claire })
      assert.equal(gone.status, 400)
      assert.match(await gone.text(), /Cette demande a expiré; recommencez à partir de l’application\./)
      const other = await post(form, { cookie: claire, origin: 'https://evil.example', 'accept-language': 'fr-CA' })
      assert.equal(other.status, 403)
      assert.match(await other.text(), /Requête d’une autre origine refusée\./)
      const stale = await post(form, { cookie: 'haraka_session=nope', 'accept-language': 'fr' })
      assert.equal(stale.status, 403)
      assert.match(
        await stale.text(),
        /<html lang="fr-CA">.*Votre session a expiré; recommencez à partir de l’application\./s,
      )
    })
  })

  describe('the error pages', () => {
    const rejected = async (extra: Record<string, string>, headers = { 'accept-language': 'fr-CA' }) => {
      const res = await plain(extra, headers)
      assert.equal(res.status, 400)
      return res.text()
    }

    it('say what is wrong in French, with the protocol code after it', async () => {
      assert.match(
        await rejected({ response_type: 'token' }),
        /<p class="err">Le paramètre response_type doit valoir code \(unsupported_response_type\)<\/p>/,
      )
      assert.match(
        await rejected({ code_challenge_method: 'plain' }),
        /PKCE avec code_challenge_method=S256 est obligatoire \(invalid_request\)/,
      )
      assert.match(await rejected({ resource: `${BASE}/other` }), /ressource inconnue \(invalid_target\)/)
      assert.match(
        await rejected({ scope: 'nope' }),
        new RegExp(`portée inconnue; portées prises en charge${NB}: mail:read mail:send admin \\(invalid_scope\\)`),
      )
      assert.match(
        await rejected({ client_id: 'nobody' }),
        /<title>Échec de l’autorisation<\/title>.*Client inconnu\./s,
      )
      assert.match(
        await rejected({ redirect_uri: 'http://127.0.0.1:1/other' }),
        /L’adresse de redirection \(URI\) n’est pas enregistrée pour ce client\./,
      )
    })

    it('stay English, and keep the wording, for the default language', async () => {
      assert.match(
        await rejected({ response_type: 'token' }, {} as never),
        /<h1>Cannot authorize this application<\/h1><p class="err">response_type must be code \(unsupported_response_type\)<\/p>/,
      )
    })

    it('keep the OAuth error_description of a redirect in English, whatever the language', async () => {
      const cookie = await login('claire@example.com', 'password-for-tests')
      const page = await (await known({}, { cookie })).text()
      const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)?.[1] as string
      const denied = await post({ pending: field('pending'), csrf: field('csrf'), decision: 'deny' }, { cookie })
      assert.equal(denied.status, 303)
      assert.equal(
        new URL(denied.headers.get('location') as string).searchParams.get('error_description'),
        'the user denied access',
      )
    })
  })
})
