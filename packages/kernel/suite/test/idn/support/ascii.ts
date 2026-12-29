import assert from 'node:assert/strict'

export const isAscii = (text: string): boolean => [...text].every((c) => c.charCodeAt(0) < 0x80)

export function assertAscii(text: string, message?: string): void {
  assert.ok(isAscii(text), message ?? `not ASCII: ${JSON.stringify(text)}`)
}
