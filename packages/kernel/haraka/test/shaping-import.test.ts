import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { compileShaping, matchRule, siteAutomation, siteForMx } from '@haraka/outbound'
import { parse } from 'yaml'
import { main } from '../src/cli.ts'
import { convertKumo, importKumo } from '../src/shaping-import.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-kumo-import-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
const file = (name: string, text: string) => {
  const f = path.join(dir, name)
  fs.writeFileSync(f, text)
  return f
}

const BASE = `
["default"]
connection_limit = 10
max_connection_rate = "100/min"
max_message_rate = "100/s"
idle_timeout = "60s"
enable_tls = "Opportunistic"

[["default".automation]]
regex = ['Messages from \\d+\\.\\d+\\.\\d+\\.\\d+ temporarily deferred', "rate limited due to IP reputation"]
action = [{SetConfig={name="max_message_rate", value="1/minute"}}, {SetConfig={name="connection_limit", value=1}}]
duration = "90m"

["generator.kumomta.internal"]
mx_rollup = false

[provider."google"]
match = [{MXSuffix=".google.com"}, {MXSuffix=".googlemail.com"}, {DomainSuffix=".gmail.com"}]
max_deliveries_per_connection = 50
provider_connection_limit = 5

[provider."yahoo"]
match = [{MXSuffix=".yahoodns.net"}]

[[provider."yahoo".automation]]
regex = "\\\\[TS?S04\\\\]"
action = "Suspend"
duration = "2 hours"
trigger = {Threshold="2/hr"}

["comcast.net"]
connection_limit = "local:25"
max_deliveries_per_connection = 1000

[[ "comcast.net".automation ]]
regex = "^(?!.*KumoMTA internal).*RL000010"
trigger = "Immediate"
action = "SuspendTenant"
duration = "5 minutes"

[[ "comcast.net".automation ]]
regex = "RL0000"
action = {SetConfig={name="max_connection_rate", value="10000/h"}}
trigger = {Threshold="2/hr"}
duration = "2 hours"

["example.com"]
mx_rollup = false
connection_limit = 3

["example.com".sources."my source"]
connection_limit = 5
`

const COMMUNITY = `
[[provider."yahoo".automation]]
regex = "\\\\[TS02\\\\]"
trigger = {Threshold="3/hr"}
action = {SetConfig={name="max_message_rate", value="1/minute"}}
duration = "30m"

[provider."gmx"]
match = [{MXSuffix=".gmx.net"}]
connection_limit = 4
`

describe('haraka shaping import kumo', () => {
  it('converts limits, providers, domains, sources and automation, and lists what it left out', async () => {
    const text = await importKumo([file('shaping.toml', BASE), file('community.toml', COMMUNITY)], '2026-12-08')
    assert.match(
      text,
      /^# Haraka shaping rules converted by `haraka shaping import kumo` on 2026-12-08 from:\n# {3}shaping.toml\n# {3}community.toml\n/,
    )
    assert.match(text, /Copyright KumoCorp and its\n# contributors, licensed under the Apache License, Version 2\.0/)
    assert.match(text, /# {3}- default: no Haraka setting for idle_timeout, enable_tls\n/)
    assert.match(text, /- generator\.kumomta\.internal: KumoMTA's own internal queue, left out/)
    assert.match(text, /- provider google: match \{"DomainSuffix":"\.gmail\.com"\} left out: only MXSuffix converts/)
    assert.match(text, /- comcast\.net automation 0 left out: regex .* is not re2 syntax/)
    const doc = parse(text)
    assert.deepEqual(doc.default, {
      max_connections: 10,
      max_connection_rate: '100/min',
      max_message_rate: '100/s',
      sources: {},
      automation: [
        {
          match: ['Messages from \\d+\\.\\d+\\.\\d+\\.\\d+ temporarily deferred', 'rate limited due to IP reputation'],
          threshold: 1,
          window: '1h',
          action: 'throttle',
          max_message_rate: '1/minute',
          max_connections: 1,
          duration: '90m',
        },
      ],
    })
    assert.deepEqual(doc.sites.google, {
      max_deliveries_per_connection: 50,
      max_site_connections: 5,
      mx_suffix: ['.google.com', '.googlemail.com'],
    })
    assert.equal(doc.sites.yahoo.automation.length, 2, 'the community rule is appended to the shipped one')
    assert.deepEqual(doc.sites.yahoo.automation[0], {
      match: ['\\[TS?S04\\]'],
      threshold: 2,
      window: '3600000ms',
      action: 'suspend',
      duration: '2 hours',
    })
    assert.equal(doc.domains['comcast.net'].max_connections, 25)
    assert.deepEqual(doc.domains['example.com'], {
      max_connections: 3,
      sources: { 'my source': { max_connections: 5 } },
      mx_rollup: false,
    })
    const s = compileShaping([doc])
    const yahoo = siteForMx(s, ['mta5.am0.yahoodns.net'])
    assert.equal(matchRule(siteAutomation(s, yahoo), '421 4.7.0 [TSS04] deferred')?.action, 'suspend')
  })

  it('leaves out what has no Haraka meaning', () => {
    const notes: string[] = []
    const { layer } = convertKumo(
      {
        scalar: 5,
        default: {
          connection_limit: 'lots',
          max_message_rate: 'fast',
          automation: [
            'not a table',
            { regex: 'x', action: 'Suspend' },
            { regex: 'x', action: 'Suspend', duration: 'soon' },
            { regex: 'x', action: 'Suspend', duration: '1h', trigger: 'Sometimes' },
            { regex: 'x', action: { SetConfig: { name: 'enable_tls', value: 'Required' } }, duration: '1h' },
            { regex: 'x', action: [], duration: '1h' },
          ],
        },
        provider: { odd: 'x', bare: { connection_limit: 2 } },
        'x.test': { sources: { s: 3 } },
      },
      notes,
    )
    assert.deepEqual(notes, [
      'scalar: not a table',
      'default: connection_limit = "lots" left out: not a count: "lots"',
      'default: max_message_rate = "fast" left out: bad rate \'fast\': expected <count>/<s|min|h|day>',
      'default automation 0 left out: not a table',
      'default automation 1 left out: no duration',
      "default automation 2 left out: bad duration 'soon'",
      'default automation 3 left out: unknown trigger "Sometimes"',
      'default automation 4 left out: no Haraka setting for SetConfig enable_tls',
      'default automation 5 left out: no Haraka action for []',
      'provider bare: no MX match here; it only extends a provider defined elsewhere',
    ])
    assert.deepEqual(layer, {
      version: 1,
      sites: { bare: { max_connections: 2 } },
      domains: { 'x.test': { sources: { s: {} } } },
    })
    assert.deepEqual(convertKumo({ default: { connection_limit: 0, replace_base: true } }).layer, {
      version: 1,
      default: { replace_base: true },
    })
  })

  it('runs as a haraka subcommand', async () => {
    const out: string[] = []
    const err: string[] = []
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), fetch }
    assert.equal(
      await main(['shaping', 'import', 'kumo', file('one.toml', '["default"]\nconnection_limit = 2\n')], io),
      0,
    )
    assert.match(out.join(''), /\ndefault:\n {2}max_connections: 2\n/)
    assert.equal(await main(['shaping', 'import'], io), 2)
    assert.match(err.join(''), /usage: haraka shaping import kumo/)
    assert.equal(await main(['shaping', 'import', 'kumo', file('bad.toml', '[[[')], io), 1)
    assert.match(err.join(''), /haraka shaping import: /)
  })
})
