/**
 * The commit level of each create: 0 when its parent is not another create of the call, else one more than that
 * create's. A create whose parent chain reaches a creation id that is not a valid create of the call, or loops, has
 * no level (null): D22 §3.4 `invalidProperties` for `parentId`.
 */
export function createLevels(parents: ReadonlyMap<string, string | null>): Map<string, number | null> {
  const levels = new Map<string, number | null>()
  const settle = (cid: string): number | null => {
    if (levels.has(cid)) return levels.get(cid) as number | null
    // a cid met again while it is being settled is on a loop
    levels.set(cid, null)
    const parent = parents.get(cid)
    let level: number | null = 0
    if (parent !== null && parent !== undefined) {
      const above = parents.has(parent) ? settle(parent) : null
      level = above === null ? null : above + 1
    }
    levels.set(cid, level)
    return level
  }
  for (const cid of parents.keys()) settle(cid)
  return levels
}
