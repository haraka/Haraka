# @haraka/groupware

Calendars and contacts: the `GroupwareStore`/`GroupwareService` contract, the JSCalendar and JSContact types, the
iCalendar and vCard codecs, iTIP/iMIP and JMAP Calendars types. The store implementation lives in `@haraka/store` and
its drivers; CalDAV/CardDAV (`@haraka/dav`) and JMAP (`@haraka/jmap`) use this package's contract and codecs in the
server process.

## What it does

- Defines `GroupwareStore` (per account: collections, byte-exact objects with ETags, put with preconditions and the UID
  rule, move, query over the index, `changesSince` sync tokens, beacons) and `GroupwareService` (open, deleteAccount,
  verify), provided as `groupwareServiceRef`. The first open of an account creates its default calendar, address book
  and scheduling inbox.
- iCalendar (RFC 5545 with VTIMEZONE, VTODO, VJOURNAL, VALARM, VFREEBUSY) and vCard 3.0/4.0 parse to jCal/jCard and
  serialise back: unfolding, folding at 75 octets without splitting UTF-8, TEXT escaping, RFC 6868 carets, unknown
  properties kept raw; vCard 3.0 ⇄ 4.0 including Apple forms.
- iCalendar ⇄ JSCalendar per draft-ietf-calext-jscalendar-icalendar, lossless through the `iCalendar` property
  (participants, alerts, locations, links, recurrence rules, RDATE/EXDATE, overrides as patches, time zones with
  generated VTIMEZONEs).
- vCard ⇄ JSContact per RFC 9555 (as updated by RFC 9982), lossless through `vCardProps`.
- Indexes: `CalendarIndex` (time spans, free-busy type, recurrence summary, alarms, organizer and attendees, text)
  within a window of two years either side of now, and `CardIndex`. Outside an object's window, time ranges, free-busy
  and VALARM triggers are answered by expanding its recurrence (`instancesOf`, `busyInstances`, `alarmTriggers`).
- `GroupwareParser`: validates an object for its collection (one UID, no METHOD, one component type, vCard 3.0 or 4.0)
  and parses iTIP messages. Content lines with control characters other than HTAB are refused (RFC 5545 §3.1,
  RFC 6350 §3.3).
- Types for iMIP scheduling (`ImipService`, `imipServiceRef`, `ImipHooks`) and JMAP Calendars
  (`JMAP_CALENDARS_CAPABILITIES`, `JMAP_CALENDARS_METHODS`).

## Public API

- `groupwareServiceRef` (`groupware.service`), `imipServiceRef` (`groupware.imip`); types `GroupwareStore`,
  `GroupwareService`, `Collection`, `StoredObject`, `GroupwareQuery`, `GroupwareBeacon`, `SyncToken`, `ImipHooks`.
- Codecs: `createICalendarCodec`, `icalendarCodec`, `vcardCodec`, `createGroupwareParser`, `groupwareParser`,
  `parseICalendar`, `serializeICalendar`, `parseVCard`, `serializeVCard`, `toJSCalendar`, `fromJSCalendar`,
  `toJSContact`, `fromJSContact`, `calendarIndex`, `cardIndex`, `vtimezone`, `intlTimeZones`, `ianaZoneFor`,
  `isIanaZone`, `indexWindow`, `DEFAULT_PRODID`.
- Interfaces `ICalendarCodec`, `VCardCodec`, `GroupwareParser`, `RecurrenceExpander`, `TimeZoneSource`.
- Free-busy beyond the index window: `busyInstances` (the index inside an object's window, the expander outside it;
  `GW_LIMIT` past the caller's limit), `instancesOf`, `fbTypeOf`, `zoneOffset`, `alarmTriggers`, `alarmReach`, and
  `FREEBUSY_MAX_INSTANCES` (10,000), the cap of the sharing view's free-busy.
- Errors: `GroupwareError` (`GW_*` codes), `UidConflictError`; ids helpers; JSCalendar and JSContact types,
  `isExclusion`.
- `GW_NO_PERMISSION`: a sharee lacks the right on a collection it knows (docs/reference/sharing.md §3).

## Configuration

None of its own. Limits and default names come from `dav.ini` (see `@haraka/dav`), read by the server's `store`
service.

## Standards

RFC 5545, 7986, 9073, 9074, 9253 (iCalendar), 2426, 6350, 9554 (vCard), 7265 (jCal), 7095 (jCard), 6868, 7809, 8984
and draft-ietf-calext-jscalendar-icalendar (JSCalendar), 9553, 9555 and 9982 (JSContact), 5546 and 6047 (iTIP/iMIP
types), RFC 4791 §4.1 and RFC 6352 §5.1 object rules, draft-ietf-jmap-calendars-35 (types).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/email-address`.
- Used by: `store`, `store-sqlite`, `store-postgres`, `dav`, `jmap`, `haraka`.

## Tests

```sh
node --test 'packages/storage/groupware/test/**/*.test.ts'
```

On the 100% coverage list. `codec-oracle.test.ts` cross-checks against `node-ical` and `ical-generator` (dev
dependencies); the RFC examples are in `test/fixtures/rfc-corpus.json`.

## Limits and gaps

- No recurrence expander: `RecurrenceExpander` is an interface only, so the index holds the first instance, RDATEs
  and overrides; non-IANA VTIMEZONEs are not evaluated (such times index as floating).
- `ImipService` has no implementation; `imipServiceRef` is unprovided.
- LANGUAGE/ALTID alternatives do not become JSContact `localizations`; vCard GEO/TZ stay in `vCardProps`;
  VCALENDAR-level properties have no JSON form; vCard 2.1 quoted-printable is not decoded.
- No rolling re-index when an object's index window has passed: such rows match time ranges as candidates and are
  answered by expansion (free-busy past `FREEBUSY_MAX_INSTANCES` instances in the range counts the event busy for all
  of it).
- No JMAP Tasks, RFC 9670 sharing or RFC 8607 managed attachments.
