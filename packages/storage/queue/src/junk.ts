import { defineNote } from '@haraka/core'

/** Set on the transaction when findings say "Junk"; it travels in the queue item's notes to the delivery step. */
export const junkNote = defineNote<{ reasons: string[]; mailbox: string }>('junk', 'transaction')
