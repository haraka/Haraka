/** A path segment of an archive URL: an address or Message-ID keeps its `@`, everything else is escaped. */
export const archiveSegment = (s: string) => encodeURIComponent(s).replaceAll('%40', '@')

/** `<origin>/lists/<list address>/`: a public list's homepage. */
export const homepageUrl = (origin: string, list: string) => `${origin}/lists/${archiveSegment(list)}/`

/** `<origin>/lists/<list address>/archive/<path>`; Message-IDs go without their angle brackets. */
export const archiveUrl = (origin: string, list: string, path = '') => `${homepageUrl(origin, list)}archive/${path}`
