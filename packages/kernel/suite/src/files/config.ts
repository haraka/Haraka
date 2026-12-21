import type { Infer, Shape } from '@haraka/config/schema'
import { MAX_FILE_SIZE_CEILING } from './limits.ts'

export const FILES_CONFIG_FILE = 'files.ini'

/** `files.ini`, read by the store service. Protocol switches live with their protocol: `jmap.ini [files]`, `dav.ini [files]`. */
export const filesConfigShape = {
  main: {
    /** Offer files at all. False: no files service, so DAV, JMAP, the webmail and MCP show none; the tables stay. */
    enabled: 'bool=true',
  },
  limits: {
    /** The largest file. Refused above 5 GiB, the most one S3 PUT writes. */
    max_file_size: { type: 'bytes', default: '2GiB', min: 1, max: MAX_FILE_SIZE_CEILING },
    /** Files and folders per account; 0 = no limit. */
    max_nodes: { type: 'int', default: 1_000_000, min: 0 },
  },
  trash: {
    /** Trash entries older than this are purged; 0 keeps them for ever. */
    keep: { type: 'duration', default: '30d', min: 0 },
    /** How often the purge sweep runs. */
    sweep_interval: { type: 'duration', default: '1h', min: 1000 },
  },
} as const satisfies Shape

export type FilesConfig = Infer<typeof filesConfigShape>
