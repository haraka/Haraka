import { definePluginFor, type MessageBody, type StandardSchemaV1 } from '@haraka/core'
import type { SmtpHooks } from '@haraka/smtp'

export const definePlugin = definePluginFor<SmtpHooks<MessageBody>>()

/**
 * A v3 single-value config file (`toobusy.maxlag`): its first line, or `fallback` when absent. v3 read these with
 * haraka-config `value`; the file name and format stay so an unchanged config dir works.
 */
export function valueFile(fallback: number): StandardSchemaV1<unknown, number> {
  return {
    '~standard': {
      version: 1,
      vendor: 'haraka',
      validate(input) {
        if (input === null || input === undefined || input === '') return { value: fallback }
        const n = Number(input)
        return Number.isFinite(n) ? { value: n } : { issues: [{ message: `expected a number, got ${String(input)}` }] }
      },
    },
  }
}
