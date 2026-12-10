import type { Uid } from '@haraka/core'
import type { ThreadKeys } from '@haraka/message-index'
import type { ThreadNode, ThreadTree } from './model.ts'

export interface ThreadInput {
  readonly uid: Uid
  readonly thread: ThreadKeys
}

const byDate = (a: ThreadInput, b: ThreadInput) => a.thread.date - b.thread.date || a.uid - b.uid

/** RFC 5256 §2.1 THREAD=ORDEREDSUBJECT. */
export function orderedSubject(messages: readonly ThreadInput[]): ThreadTree {
  const groups = new Map<string, ThreadInput[]>()
  for (const m of messages.toSorted(byDate)) {
    const group = groups.get(m.thread.baseSubject) ?? []
    groups.set(m.thread.baseSubject, group)
    group.push(m)
  }
  return [...groups.values()].map(([first, ...rest]) => ({
    uid: (first as ThreadInput).uid,
    children: rest.map((m) => ({ uid: m.uid, children: [] })),
  }))
}

interface Container {
  message: ThreadInput | null
  parent: Container | null
  children: Container[]
}

const isAncestor = (a: Container, b: Container): boolean => {
  for (let p: Container | null = b; p; p = p.parent) if (p === a) return true
  return false
}

const link = (parent: Container, child: Container) => {
  if (child.parent) child.parent.children = child.parent.children.filter((c) => c !== child)
  child.parent = parent
  parent.children.push(child)
}

/** The earliest message in a subtree: a dummy container sorts by its first child (RFC 5256 §2.2 step 4). */
const dateOf = (c: Container): ThreadInput => {
  if (c.message) return c.message
  return c.children.map(dateOf).toSorted(byDate)[0] as ThreadInput
}

const sortTree = (cs: Container[]): Container[] => {
  for (const c of cs) c.children = sortTree(c.children)
  return cs.toSorted((a, b) => byDate(dateOf(a), dateOf(b)))
}

/** Removes dummies without children and promotes the children of dummies, except a root dummy with several. */
function prune(cs: readonly Container[], root: boolean): Container[] {
  const out: Container[] = []
  for (const c of cs) {
    c.children = prune(c.children, false)
    for (const k of c.children) k.parent = c
    if (c.message || (root && c.children.length > 1)) out.push(c)
    else out.push(...c.children)
  }
  return out
}

const toNode = (c: Container): ThreadNode => ({ uid: c.message?.uid ?? null, children: c.children.map(toNode) })

/** RFC 5256 §2.2 THREAD=REFERENCES. */
export function references(messages: readonly ThreadInput[]): ThreadTree {
  const byId = new Map<string, Container>()
  const all: Container[] = []
  const container = (id: string) => {
    let c = byId.get(id)
    if (!c) {
      c = { message: null, parent: null, children: [] }
      byId.set(id, c)
      all.push(c)
    }
    return c
  }
  for (const m of messages) {
    const id = m.thread.messageId
    let own = id === null ? undefined : byId.get(id)
    if (!own || own.message) {
      own = { message: m, parent: null, children: [] }
      all.push(own)
      if (id !== null && !byId.has(id)) byId.set(id, own)
    } else own.message = m
    const refs = m.thread.references.length ? m.thread.references : m.thread.inReplyTo ? [m.thread.inReplyTo] : []
    let prev: Container | null = null
    for (const ref of refs) {
      const c = container(ref)
      if (prev && !c.parent && !isAncestor(c, prev)) link(prev, c)
      prev = c
    }
    if (own.parent) own.parent.children = own.parent.children.filter((c) => c !== own)
    own.parent = null
    if (prev && prev !== own && !isAncestor(own, prev)) link(prev, own)
  }
  const roots = sortTree(
    prune(
      all.filter((c) => !c.parent),
      true,
    ),
  )
  for (const r of roots) r.parent = null
  const subjects = new Map<string, Container>()
  const merged: Container[] = []
  for (const r of roots) {
    const subject = dateOf(r).thread.baseSubject
    const other = subject ? subjects.get(subject) : undefined
    if (!other) {
      if (subject) subjects.set(subject, r)
      merged.push(r)
      continue
    }
    if (!other.message && !r.message) {
      for (const k of r.children) link(other, k)
    } else if (!other.message || (r.message?.thread.isReply && !other.message.thread.isReply)) {
      link(other, r)
    } else if (!r.message || (other.message.thread.isReply && !r.message.thread.isReply)) {
      const at = merged.indexOf(other)
      link(r, other)
      merged[at] = r
      subjects.set(subject as string, r)
    } else {
      const dummy: Container = { message: null, parent: null, children: [] }
      const at = merged.indexOf(other)
      link(dummy, other)
      link(dummy, r)
      merged[at] = dummy
      subjects.set(subject as string, dummy)
    }
  }
  return sortTree(merged).map(toNode)
}
