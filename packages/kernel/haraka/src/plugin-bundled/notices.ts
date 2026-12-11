import { definePlugin } from './define.ts'

/**
 * v3 plugins whose job v4 does itself. Each keeps an unchanged config/plugins line loading: it logs where the feature
 * lives now and does nothing else.
 */
const notice = (name: string, text: string) =>
  definePlugin({
    name,
    setup(env) {
      env.log.notice(`${name}: ${text}`)
    },
  })

export const builtInNotices = [
  notice('tls', 'STARTTLS is built in (tls.ini, [listener:*] tls=); this config/plugins line is not needed'),
  notice('xclient', 'XCLIENT is built in for the hosts in smtp.ini [xclient] hosts and config/xclient.hosts'),
  notice('reseed_rng', 'not needed: node:crypto seeds itself in every process'),
  notice('profile', 'removed: use node --cpu-prof or --inspect'),
]
