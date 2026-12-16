import type { AccountId, Cancellable } from 'haraka/core'
import { icalendarCodec, type JCal, type JCalProperty } from '#groupware'
import { busyPeriods, freeBusyCalendar, viewBusy } from '../caldav.ts'
import { CAL, D, DavError, readBody, xmlResponse } from '../http.ts'
import type { DavPath } from '../paths.ts'
import { type DavRequest, requirePrivilege, resolve } from '../resource.ts'
import { type XmlElement, x } from '../xml.ts'
import { myAddresses } from './implicit.ts'
import { calAddress } from './itip.ts'
import { MAX_SCHEDULE_RECIPIENTS } from './scheduler.ts'

const decoder = new TextDecoder()

const at = (p: JCalProperty | undefined) => Date.parse(String(p?.[3] ?? ''))

/**
 * RFC 6638 §5: a VFREEBUSY REQUEST POSTed to the user's scheduling outbox. Each attendee on this server gets a
 * VFREEBUSY REPLY over their calendars (transparent ones aside); anyone else 3.7. Other iTIP methods are sent by
 * implicit scheduling, not POST (403 CALDAV:valid-scheduling-message).
 */
export async function outboxPost(req: DavRequest, path: DavPath, signal: Cancellable): Promise<Response> {
  const r = await resolve(req, path)
  if (r.type !== 'schedule-outbox' || !req.scheduler || !req.parser)
    throw new DavError(405, null, { allow: 'OPTIONS, PROPFIND, REPORT' })
  // a delegate holding the owner's calendar template `r` asks for free/busy as the owner (DESIGN §1)
  requirePrivilege(r, '{urn:ietf:params:xml:ns:caldav}schedule-send-freebusy')
  const type = req.request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (type !== 'text/calendar') throw new DavError(415)
  const bytes = await readBody(
    req.request,
    req.config.limits.max_resource_size,
    () => new DavError(403, CAL('max-resource-size')),
  )
  if (req.log.isLevelEnabled('protocol'))
    for (const line of decoder.decode(bytes).split(/\r?\n/)) if (line) req.log.protocol(`C: ${line}`)
  let ical: JCal
  try {
    ical = req.parser.parseItip(bytes, { window: { start: req.now, end: req.now } }).ical
  } catch {
    throw new DavError(403, CAL('valid-calendar-data'))
  }
  // parseItip refuses data without METHOD
  const method = String(ical[1].find((p) => p[0] === 'method')?.[3]).toUpperCase()
  const fb = ical[2].find((c) => c[0] === 'vfreebusy')
  if (method !== 'REQUEST' || !fb) throw new DavError(403, CAL('valid-scheduling-message'))
  const organizer = fb[1].find((p) => p[0] === 'organizer')
  const owner = r.rights === null ? req.principal : (await req.store(r.account as AccountId)).owner
  if (!organizer || !myAddresses(owner).includes(calAddress(organizer[3])))
    throw new DavError(403, CAL('organizer-allowed'))
  const range = { start: at(fb[1].find((p) => p[0] === 'dtstart')), end: at(fb[1].find((p) => p[0] === 'dtend')) }
  if (!(range.end > range.start)) throw new DavError(403, CAL('valid-calendar-data'))
  const uid = String(fb[1].find((p) => p[0] === 'uid')?.[3] ?? '')
  // Apple clients name the event being scheduled: its own time is no conflict (CalendarServer extension)
  const mask = fb[1].find((p) => p[0] === 'x-calendarserver-mask-uid')?.[3]
  const maskUid = mask === undefined ? undefined : String(mask)
  const attendees = fb[1].filter((p) => p[0] === 'attendee')
  if (attendees.length > MAX_SCHEDULE_RECIPIENTS) throw new DavError(403, CAL('max-attendees-per-instance'))
  const tenant = (await req.actor()).tenant
  const responses: XmlElement[] = []
  for (const attendee of attendees) {
    const recipient = x(CAL('recipient'), {}, x(D('href'), {}, String(attendee[3])))
    const account = await req.scheduler.localAccount(calAddress(attendee[3]), signal, tenant)
    if (account === null) {
      responses.push(x(CAL('response'), {}, recipient, x(CAL('request-status'), {}, '3.7;Invalid calendar user')))
      continue
    }
    // another user's busy time is what its view lets the user read (`0`); none at all is no authority
    const store = await req.store(account).catch(() => null)
    if (store === null) {
      responses.push(x(CAL('response'), {}, recipient, x(CAL('request-status'), {}, '3.8;No authority')))
      continue
    }
    const busy =
      account === req.principal.account
        ? await busyPeriods(
            req,
            store,
            (await store.collections('calendar', signal)).filter(
              (c) => c.role !== 'inbox' && c.includeInAvailability !== 'none',
            ),
            range,
            maskUid,
          )
        : viewBusy(await store.freeBusy(range, signal, maskUid))
    const reply = freeBusyCalendar({ uid, organizer, attendee }, range, req.now, busy)
    responses.push(
      x(
        CAL('response'),
        {},
        recipient,
        x(CAL('request-status'), {}, '2.0;Success'),
        x(CAL('calendar-data'), {}, decoder.decode(icalendarCodec.serialize(reply))),
      ),
    )
  }
  return xmlResponse(200, x(CAL('schedule-response'), {}, ...responses))
}
