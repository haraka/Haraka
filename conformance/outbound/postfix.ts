import path from 'node:path'
import { type Container, docker, runDetached } from '../lib/docker.ts'
import { runScenario, type ScenarioResult } from './scenario.ts'

const FIXTURES = path.join(import.meta.dirname, 'fixtures')

/** Mailbox users the container accepts at `example.test`; any other recipient gets Postfix's 550 5.1.1. */
export const POSTFIX_USERS = ['bob', 'carol'] as const

/**
 * A black-box Postfix (Alpine package) on 127.0.0.1:`port` for `example.test`, offering STARTTLS with the test
 * certificate (`mx.example.test`). Postfix is not GPL (IPL/EPL), but it runs only as a container all the same.
 */
export const postfixScript = [
  'set -e',
  'apk add --no-cache postfix >/dev/null',
  ...POSTFIX_USERS.map((u) => `adduser -D ${u}`),
  'postconf -e myhostname=mx.example.test "mydestination=example.test, localhost" inet_protocols=ipv4',
  'postconf -e mynetworks=0.0.0.0/0 smtpd_tls_cert_file=/certs/mx.pem smtpd_tls_key_file=/certs/mx.key',
  'postconf -e smtpd_tls_security_level=may smtputf8_enable=yes maillog_file=/dev/stdout home_mailbox=',
  'newaliases',
  'exec postfix start-fg',
].join('\n')

export interface Postfix {
  readonly container: Container
  readonly port: number
  /** The mbox of a local user, `''` before the first delivery. */
  mailbox(user: string): Promise<string>
  /** Waits until Postfix answers on its port. */
  ready(timeoutMs?: number): Promise<void>
}

export async function startPostfix(port: number, bin = 'docker'): Promise<Postfix> {
  const container = await runDetached(
    's-outbound-postfix',
    ['-p', `127.0.0.1:${port}:25`, '-v', `${FIXTURES}:/certs:ro`, 'alpine:3.20', 'sh', '-c', postfixScript],
    bin,
  )
  return {
    container,
    port,
    mailbox: (user) => docker(['exec', container.name, 'sh', '-c', `cat /var/mail/${user} 2>/dev/null || true`], bin),
    async ready(timeoutMs = 60_000) {
      const end = Date.now() + timeoutMs
      for (;;) {
        const logs = await docker(['logs', container.name], bin).catch(() => '')
        if (/daemon started/.test(logs)) return
        if (Date.now() > end) throw new Error(`postfix did not start:\n${logs}`)
        await new Promise((r) => setTimeout(r, 500))
      }
    },
  }
}

/** What the scenario must show against a real MTA: the problems, or none. */
export function checkScenario(r: ScenarioResult, mailboxes: { bob: string; carol: string } | null): string[] {
  const problems: string[] = []
  const has = (e: string) => r.events.includes(e)
  if (!has('delivered:bob@example.test,carol@example.test'))
    problems.push('first message not delivered to bob and carol')
  if (!r.events.some((e) => e.startsWith('bounce:nosuchuser@example.test:55')))
    problems.push('unknown user not bounced 55x')
  if (!has('delivered:bob@example.test')) problems.push('second message or the DSN not delivered to bob')
  if (r.reused < 1) problems.push('no connection was reused')
  // a reused connection has no TLS attempt of its own (`tls: null`)
  if (!r.reports.every((p) => p.secured && (p.tls === null || p.tls.result === 'success'))) {
    problems.push('a delivery was not over verified TLS')
  }
  if (mailboxes) {
    if (!/Subject: first[\s\S]*Grüße aus Haraka v4\n\.a dot line/.test(mailboxes.bob))
      problems.push('bob lacks the first message')
    if (!/Subject: second/.test(mailboxes.bob)) problems.push('bob lacks the second message')
    if (
      !/Undelivered Mail Returned to Sender[\s\S]*Final-Recipient: rfc822; nosuchuser@example\.test/.test(mailboxes.bob)
    ) {
      problems.push('bob lacks the DSN for nobody')
    }
    if (!/Subject: first/.test(mailboxes.carol)) problems.push('carol lacks the first message')
  }
  return problems
}

/** `node conformance/outbound/postfix.ts [--port 22525]`: the scenario against a Postfix container. */
export async function main(argv: string[], bin = 'docker'): Promise<number> {
  const i = argv.indexOf('--port')
  const port = i >= 0 ? Number(argv[i + 1]) : 22525
  const postfix = await startPostfix(port, bin)
  try {
    await postfix.ready()
    const result = await runScenario(port)
    const mailboxes = { bob: await postfix.mailbox('bob'), carol: await postfix.mailbox('carol') }
    const problems = checkScenario(result, mailboxes)
    const tls = result.reports.map((p) => ({ host: p.host, secured: p.secured, tls: p.tls }))
    process.stdout.write(
      `${JSON.stringify({ events: result.events, reused: result.reused, tls, problems }, null, 2)}\n`,
    )
    return problems.length ? 1 : 0
  } finally {
    await postfix.container.stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
