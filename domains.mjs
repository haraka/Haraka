// The domains this host accepts mail for: config/host_list, where a ^…$ entry is a regex.
// Haraka v4 reads the same table (rules.domain) when no directory service is installed.

import config from 'haraka-config'

import logger from './logger.js'

const regex_entry_re = /^\^(.+)\$$/

let names = new Set()
let pattern = null

// one bad regex must not take the rest of the domains down with it
function compile(patterns) {
  const valid = patterns.filter((p) => {
    try {
      new RegExp(p)
      return true
    } catch (err) {
      logger.logerror(`config/host_list: skipping ${p}: ${err.message}`)
      return false
    }
  })
  return valid.length ? new RegExp(`^(?:${valid.join('|')})$`, 'i') : null
}

function load() {
  const listed = new Set()
  const patterns = []
  for (const entry of config.get('host_list', 'list', load)) {
    const regex = regex_entry_re.exec(entry)
    if (regex) patterns.push(regex[1])
    else listed.add(entry.toLowerCase())
  }
  names = listed
  // rcpt_to.in_host_list still accepts the deprecated file's domains; core must agree or their mail loops
  pattern = compile([...patterns, ...config.get('host_list_regex', 'list', load)])
}

load()

// 'local' for a domain this host accepts mail for, else null, as v4's rules.domain() answers
export const kind = (domain) => {
  if (!domain) return null
  const name = String(domain).toLowerCase().replace(/\.$/, '')
  return names.has(name) || pattern?.test(name) ? 'local' : null
}
