import type { FilesDriver } from 'haraka-suite/store'
import type { SharingHarness } from '../sharing/world.ts'

/** A sharing harness whose parts also carry the driver's files half (the store drivers have one). */
export const withFiles = (h: SharingHarness): SharingHarness => ({
  ...h,
  async open() {
    const parts = await h.open()
    return { ...parts, files: (parts.driver as unknown as { files: FilesDriver }).files }
  },
})
