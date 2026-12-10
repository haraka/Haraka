import fs from 'node:fs'
import net from 'node:net'

/**
 * A tiny in-memory IMAP + LMTP server that speaks exactly the commands the conformance harnesses send. It is the
 * known-good target for their self-tests, and its planted bugs prove each oracle catches what it claims to.
 */
export type MiniBug = 'ack-before-write' | 'reuse-uid' | 'drop-flags' | 'odd-fetch'

export interface MiniOptions {
  dataFile?: string
  bug?: MiniBug
}

interface Msg {
  uid: number
  modseq: number
  flags: string[]
  body: string
}
interface Box {
  uidvalidity: number
  uidnext: number
  hms: number
  msgs: Msg[]
}
interface State {
  nextUidvalidity: number
  modseq: number
  boxes: Record<string, Box>
}

export interface MiniServer {
  imapPort: number
  lmtpPort: number
  close(): Promise<void>
}

const unquote = (s: string) => s.replace(/^"(.*)"$/, '$1')

function uidSet(set: string, box: Box): Msg[] {
  const max = box.msgs.at(-1)?.uid ?? 0
  const want = (uid: number) =>
    set.split(',').some((part) => {
      const [a, b] = part.split(':').map((x) => (x === '*' ? max : Number(x))) as [number, number | undefined]
      return b === undefined ? uid === a : uid >= Math.min(a, b) && uid <= Math.max(a, b)
    })
  return box.msgs.filter((m) => want(m.uid))
}

export async function startMini(opt: MiniOptions = {}): Promise<MiniServer> {
  const fresh = (): State => ({
    nextUidvalidity: 2,
    modseq: 1,
    boxes: {
      INBOX: { uidvalidity: 1, uidnext: 1, hms: 1, msgs: [] },
      Archive: { uidvalidity: 2, uidnext: 1, hms: 1, msgs: [] },
    },
  })
  const state: State =
    opt.dataFile && fs.existsSync(opt.dataFile)
      ? (JSON.parse(fs.readFileSync(opt.dataFile, 'utf8')) as State)
      : { ...fresh(), nextUidvalidity: 3 }
  const persist = () => {
    if (!opt.dataFile) return
    fs.writeFileSync(`${opt.dataFile}.tmp`, JSON.stringify(state))
    fs.renameSync(`${opt.dataFile}.tmp`, opt.dataFile)
  }
  /** a reply that reports a change goes out only after the change is on disk, unless the bug is planted */
  const durable = (send: () => void) => {
    if (opt.bug === 'ack-before-write') {
      send()
      // a wide window so a kill lands inside it on a loaded machine: the oracle's test must not be flaky
      setTimeout(persist, 400)
    } else {
      persist()
      send()
    }
  }
  const bump = (box: Box) => {
    state.modseq++
    box.hms = state.modseq
    return state.modseq
  }
  const append = (box: Box, body: string, flags: string[]) => {
    const uid = opt.bug === 'reuse-uid' && box.msgs.length === 0 && box.uidnext > 1 ? 1 : box.uidnext
    box.uidnext = Math.max(box.uidnext, uid + 1)
    const msg = { uid, modseq: bump(box), flags, body }
    box.msgs.push(msg)
    return msg
  }

  const imap = net.createServer((sock) => {
    let buf = Buffer.alloc(0)
    let selected: string | undefined
    const send = (s: string) => sock.write(s, 'latin1')
    const fetchLine = (seq: number, m: Msg, items: string) => {
      const parts = [`UID ${m.uid}`]
      if (/MODSEQ/i.test(items)) parts.push(`MODSEQ (${m.modseq})`)
      if (/FLAGS/i.test(items)) parts.push(`FLAGS (${(opt.bug === 'drop-flags' ? [] : m.flags).join(' ')})`)
      const hdr = items.match(/BODY(?:\.PEEK)?\[HEADER\.FIELDS \(([^)]*)\)\]/i)
      if (hdr) {
        const names = (hdr[1] as string).toLowerCase().split(' ')
        const head = m.body.split('\r\n\r\n')[0] as string
        const text = `${head
          .split('\r\n')
          .filter((l) => names.includes((l.split(':')[0] as string).toLowerCase()))
          .join('\r\n')}\r\n\r\n`
        parts.push(`BODY[HEADER.FIELDS (${(hdr[1] as string).toUpperCase()})] {${text.length}}\r\n${text}`)
      }
      if (/BODY(\.PEEK)?\[\]/i.test(items)) parts.push(`BODY[] {${m.body.length}}\r\n${m.body}`)
      if (opt.bug === 'odd-fetch') parts.reverse()
      return `* ${seq} FETCH (${parts.join(' ')})\r\n`
    }
    const command = (tag: string, line: string, literal?: string) => {
      const ok = (text = 'done') => send(`${tag} OK ${text}\r\n`)
      const no = (text: string) => send(`${tag} NO ${text}\r\n`)
      const [verb0, ...rest] = line.split(' ')
      let verb = (verb0 as string).toUpperCase()
      let args = rest.join(' ')
      if (verb === 'UID') {
        const [v, ...r] = args.split(' ')
        verb = `UID ${(v as string).toUpperCase()}`
        args = r.join(' ')
      }
      const box = selected ? state.boxes[selected] : undefined
      switch (verb) {
        case 'LOGIN':
          return ok('logged in')
        case 'CAPABILITY':
          send('* CAPABILITY IMAP4rev1 UIDPLUS MOVE CONDSTORE LITERAL+\r\n')
          return ok()
        case 'ENABLE':
          send('* ENABLED CONDSTORE\r\n')
          return ok()
        case 'NOOP':
          return ok()
        case 'LIST':
          for (const name of Object.keys(state.boxes).sort()) send(`* LIST () "/" "${name}"\r\n`)
          return ok()
        case 'SELECT':
        case 'EXAMINE': {
          const name = unquote(args)
          const b = state.boxes[name]
          if (!b) return no('no such mailbox')
          selected = name
          send(
            `* ${b.msgs.length} EXISTS\r\n* OK [UIDVALIDITY ${b.uidvalidity}] v\r\n* OK [UIDNEXT ${b.uidnext}] n\r\n* OK [HIGHESTMODSEQ ${b.hms}] m\r\n`,
          )
          return ok(verb === 'SELECT' ? '[READ-WRITE] selected' : '[READ-ONLY] examined')
        }
        case 'UID SEARCH':
          if (!box) return no('select first')
          send(`* SEARCH${box.msgs.map((m) => ` ${m.uid}`).join('')}\r\n`)
          return ok()
        case 'UID FETCH': {
          if (!box) return no('select first')
          const [set, ...items] = args.split(' ')
          const itemText = items.join(' ')
          const seen = /BODY\[\]/i.test(itemText)
          const out: string[] = []
          for (const m of uidSet(set as string, box)) {
            if (seen && !m.flags.includes('\\Seen')) {
              m.flags.push('\\Seen')
              m.modseq = bump(box)
            }
            out.push(fetchLine(box.msgs.indexOf(m) + 1, m, itemText))
          }
          return durable(() => {
            for (const l of out) send(l)
            ok()
          })
        }
        case 'UID STORE': {
          if (!box) return no('select first')
          const m = args.match(/^(\S+) ([+-]?)FLAGS(\.SILENT)? \(([^)]*)\)$/i)
          if (!m) return send(`${tag} BAD store syntax\r\n`)
          const flags = (m[4] as string).split(' ').filter(Boolean)
          const out: string[] = []
          for (const msg of uidSet(m[1] as string, box)) {
            if (m[2] === '+') msg.flags = [...new Set([...msg.flags, ...flags])]
            else if (m[2] === '-') msg.flags = msg.flags.filter((f) => !flags.includes(f))
            else msg.flags = flags
            msg.modseq = bump(box)
            if (!m[3]) out.push(fetchLine(box.msgs.indexOf(msg) + 1, msg, 'FLAGS MODSEQ'))
          }
          return durable(() => {
            for (const l of out) send(l)
            ok()
          })
        }
        case 'UID COPY':
        case 'UID MOVE': {
          if (!box || !selected) return no('select first')
          const [set, dest] = args.split(' ') as [string, string]
          const to = state.boxes[unquote(dest)]
          if (!to) return no('[TRYCREATE] no such mailbox')
          const moving = uidSet(set, box)
          if (!moving.length) return ok('nothing')
          const pairs = moving.map((m) => [m.uid, append(to, m.body, [...m.flags]).uid])
          const expunged: number[] = []
          if (verb === 'UID MOVE') {
            for (const m of moving) expunged.push(box.msgs.indexOf(m) + 1)
            box.msgs = box.msgs.filter((m) => !moving.includes(m))
            bump(box)
          }
          const code = `COPYUID ${to.uidvalidity} ${pairs.map((p) => p[0]).join(',')} ${pairs.map((p) => p[1]).join(',')}`
          return durable(() => {
            if (verb === 'UID MOVE') {
              send(`* OK [${code}] moved\r\n`)
              for (const seq of expunged.reverse()) send(`* ${seq} EXPUNGE\r\n`)
              return ok()
            }
            ok(`[${code}] copied`)
          })
        }
        case 'UID EXPUNGE': {
          if (!box) return no('select first')
          const gone = uidSet(args, box).filter((m) => m.flags.includes('\\Deleted'))
          box.msgs = box.msgs.filter((m) => !gone.includes(m))
          if (gone.length) bump(box)
          return durable(() => ok())
        }
        case 'APPEND': {
          const m = args.match(/^("[^"]*"|\S+)(?: \(([^)]*)\))?/)
          const to = state.boxes[unquote((m as RegExpMatchArray)[1] as string)]
          if (!to || literal === undefined) return no('[TRYCREATE] no such mailbox')
          const msg = append(to, literal, ((m as RegExpMatchArray)[2] ?? '').split(' ').filter(Boolean))
          return durable(() => ok(`[APPENDUID ${to.uidvalidity} ${msg.uid}] appended`))
        }
        case 'CREATE': {
          const name = unquote(args)
          if (state.boxes[name]) return no('[ALREADYEXISTS] exists')
          state.boxes[name] = { uidvalidity: ++state.nextUidvalidity, uidnext: 1, hms: 1, msgs: [] }
          return durable(() => ok())
        }
        case 'DELETE': {
          const name = unquote(args)
          if (!state.boxes[name] || name === 'INBOX') return no('cannot delete')
          delete state.boxes[name]
          return durable(() => ok())
        }
        case 'RENAME': {
          const [from, to] = args.split(' ').map(unquote) as [string, string]
          const b = state.boxes[from]
          if (!b || state.boxes[to]) return no('cannot rename')
          if (from === 'INBOX') {
            state.boxes[to] = { uidvalidity: ++state.nextUidvalidity, uidnext: b.uidnext, hms: b.hms, msgs: b.msgs }
            state.boxes.INBOX = { ...b, msgs: [] }
          } else {
            state.boxes[to] = b
            delete state.boxes[from]
          }
          return durable(() => ok())
        }
        case 'LOGOUT':
          send('* BYE bye\r\n')
          ok()
          return void sock.end()
        default:
          send(`${tag} BAD unknown command\r\n`)
      }
    }
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const eol = buf.indexOf('\r\n')
        if (eol < 0) return
        const line = buf.subarray(0, eol).toString('latin1')
        const lit = line.match(/ \{(\d+)(\+?)\}$/)
        if (lit) {
          const n = Number(lit[1])
          if (buf.length < eol + 2 + n + 2) {
            if (!lit[2] && !(sock as net.Socket & { asked?: boolean }).asked) {
              ;(sock as net.Socket & { asked?: boolean }).asked = true
              send('+ go ahead\r\n')
            }
            return
          }
          ;(sock as net.Socket & { asked?: boolean }).asked = false
          const literal = buf.subarray(eol + 2, eol + 2 + n).toString('latin1')
          buf = buf.subarray(eol + 2 + n + 2)
          const [tag, ...rest] = line.slice(0, lit.index).split(' ')
          command(tag as string, rest.join(' '), literal)
          continue
        }
        buf = buf.subarray(eol + 2)
        const [tag, ...rest] = line.split(' ')
        command(tag as string, rest.join(' '))
      }
    })
    sock.on('error', () => {})
    send('* OK [CAPABILITY IMAP4rev1] mini ready\r\n')
  })

  const lmtp = net.createServer((sock) => {
    let buf = ''
    let rcpts: string[] = []
    let inData = false
    sock.setEncoding('latin1')
    sock.on('data', (d: string) => {
      buf += d
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n')
          if (end < 0) return
          const body = `${buf.slice(0, end).replace(/(^|\r\n)\.\./g, '$1.')}\r\n`
          buf = buf.slice(end + 5)
          inData = false
          const inbox = state.boxes.INBOX as Box
          const uids = rcpts.map(() => append(inbox, body, []).uid)
          durable(() => {
            for (const [i, r] of rcpts.entries()) sock.write(`250 2.0.0 <${r}> delivered uid=${uids[i]}\r\n`)
          })
          rcpts = []
          continue
        }
        const eol = buf.indexOf('\r\n')
        if (eol < 0) return
        const line = buf.slice(0, eol)
        buf = buf.slice(eol + 2)
        const verb = (line.split(/[ :]/)[0] as string).toUpperCase()
        if (verb === 'LHLO') sock.write('250-mini\r\n250 PIPELINING\r\n')
        else if (verb === 'MAIL') sock.write('250 ok\r\n')
        else if (verb === 'RCPT') {
          const rcpt = line.replace(/^RCPT TO:<(.*)>.*$/i, '$1')
          if (rcpt.startsWith('nobody@')) sock.write('550 5.1.1 no such user\r\n')
          else {
            rcpts.push(rcpt)
            sock.write('250 ok\r\n')
          }
        } else if (verb === 'DATA') {
          inData = true
          sock.write('354 go\r\n')
        } else if (verb === 'QUIT') sock.end('221 bye\r\n')
        else sock.write('500 what\r\n')
      }
    })
    sock.on('error', () => {})
    sock.write('220 mini LMTP\r\n')
  })

  const listen = (s: net.Server) =>
    new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as net.AddressInfo).port)))
  const [imapPort, lmtpPort] = [await listen(imap), await listen(lmtp)]
  return {
    imapPort,
    lmtpPort,
    close: async () => {
      await Promise.all([imap, lmtp].map((s) => new Promise((r) => s.close(r))))
    },
  }
}

/** `node mini-imap.ts <dataFile> [bug]`: reports its ports over IPC and on stdout */
if (import.meta.main) {
  const server = await startMini({ dataFile: process.argv[2], bug: process.argv[3] as MiniBug | undefined })
  const ready = { ready: true, imapPort: server.imapPort, lmtpPort: server.lmtpPort }
  process.send?.(ready)
  process.stdout.write(`${JSON.stringify(ready)}\n`)
}
