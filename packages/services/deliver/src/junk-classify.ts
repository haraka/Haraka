import { definePluginFor, quarantine } from '@haraka/core'
import { junkNote } from '@haraka/queue'
import type { DeliverHooks } from './index.ts'

/** The delivery step's classify hook: a message marked Junk goes to that mailbox (07 §4.2). */
export const junkClassify = definePluginFor<DeliverHooks>()({
  name: 'junk_classify',
  hooks: {
    deliver_classify(ctx) {
      const note = ctx.delivery.item.notes[junkNote.name] as { reasons: string[]; mailbox: string } | undefined
      if (!note) return
      return quarantine(note.reasons.join(', '), note.mailbox)
    },
  },
})
