// The domains this host accepts mail for: config/host_list and config/host_list_regex.
// Haraka v4 reads the same table (rules.domain) when no directory service is installed.

import config from 'haraka-config'

import logger from './logger.js'

let names = new Set()
let pattern = null

function load_names() {
  names = new Set(config.get('host_list', 'list', load_names).map((name) => name.toLowerCase()))
}

function load_pattern() {
  const list = config.get('host_list_regex', 'list', load_pattern)
  try {
    pattern = list.length ? new RegExp(`^(?:${list.join('|')})$`, 'i') : null
  } catch (err) {
    logger.logerror(`config/host_list_regex: ${err.message}`)
  }
}

load_names()
load_pattern()

// 'local' for a domain this host accepts mail for, else null, as v4's rules.domain() answers
export const kind = (domain) => {
  if (!domain) return null
  const name = String(domain).toLowerCase().replace(/\.$/, '')
  return names.has(name) || pattern?.test(name) ? 'local' : null
}
