import type { Uid } from 'haraka/core'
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
  // a container without children is an ancestor of itself only: a chain of replies stays linear, not quadratic
  if (!a.children.length) return a === b
  for (let p: Container | null = b; p; p = p.parent) if (p === a) return true
  return false
}

const link = (parent: Container, child: Container) => {
  if (child.parent) child.parent.children = child.parent.children.filter((c) => c !== child)
  child.parent = parent
  parent.children.push(child)
}

/**
 * Every container of the forest, each after its parent; read backwards, children come before their parent. The walks
 * below are loops over it, as a reply chain may be deeper than the call stack.
 */
function preorder(cs: readonly Container[]): Container[] {
  const out: Container[] = []
  const stack = [...cs]
  while (stack.length) {
    const c = stack.pop() as Container
    out.push(c)
    for (const k of c.children) stack.push(k)
  }
  return out
}

/** The earliest message in each subtree: a dummy container sorts by its first child (RFC 5256 §2.2 step 4). */
function earliest(cs: readonly Container[]): Map<Container, ThreadInput> {
  const out = new Map<Container, ThreadInput>()
  const all = preorder(cs)
  for (let i = all.length - 1; i >= 0; i--) {
    const c = all[i] as Container
    let first = c.message
    if (!first)
      for (const k of c.children) {
        const d = out.get(k) as ThreadInput
        if (!first || byDate(d, first) < 0) first = d
      }
    out.set(c, first as ThreadInput)
  }
  return out
}

function sortTree(cs: readonly Container[]): Container[] {
  const first = earliest(cs)
  const order = (a: Container, b: Container) => byDate(first.get(a) as ThreadInput, first.get(b) as ThreadInput)
  for (const c of first.keys()) c.children = c.children.toSorted(order)
  return cs.toSorted(order)
}

/** Removes dummies without children and promotes the children of dummies, except a root dummy with several. */
function prune(roots: readonly Container[]): Container[] {
  const all = preorder(roots)
  for (let i = all.length - 1; i >= 0; i--) {
    const c = all[i] as Container
    const children: Container[] = []
    for (const k of c.children)
      if (k.message) children.push(k)
      else for (const g of k.children) children.push(g)
    for (const k of children) k.parent = c
    c.children = children
  }
  const out: Container[] = []
  for (const c of roots)
    if (c.message || c.children.length > 1) out.push(c)
    else for (const k of c.children) out.push(k)
  return out
}

function toTree(cs: readonly Container[]): ThreadTree {
  const nodes = new Map<Container, ThreadNode>()
  const all = preorder(cs)
  for (let i = all.length - 1; i >= 0; i--) {
    const c = all[i] as Container
    nodes.set(c, { uid: c.message?.uid ?? null, children: c.children.map((k) => nodes.get(k) as ThreadNode) })
  }
  return cs.map((c) => nodes.get(c) as ThreadNode)
}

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
  const roots = sortTree(prune(all.filter((c) => !c.parent)))
  for (const r of roots) r.parent = null
  const first = earliest(roots)
  const subjects = new Map<string, Container>()
  const merged: Container[] = []
  for (const r of roots) {
    const subject = (first.get(r) as ThreadInput).thread.baseSubject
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
  return toTree(sortTree(merged))
}
