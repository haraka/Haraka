import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { intlTimeZones } from '../../src/groupware/index.ts'
import { dates, eventOf, ids, take } from './support/expand.ts'

const NY = 'America/New_York'

interface Golden {
  readonly title: string
  readonly start: string
  readonly rules: readonly string[]
  readonly expected: readonly string[]
  /** The RFC lists the first instances of an unbounded rule ("..."). */
  readonly open?: true
  readonly extra?: readonly string[]
}

const times = (day: string, list: string) => list.split(',').map((t) => `${day}T${t.padStart(5, '0')}:00`)

const twentyMinutes = (day: string) =>
  [9, 10, 11, 12, 13, 14, 15, 16].flatMap((h) =>
    [0, 20, 40].map((m) => `${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`),
  )

/** RFC 5545 §3.8.5.3, every RRULE example; all in America/New_York. */
const GOLDENS: readonly Golden[] = [
  { title: 'daily for 10', start: '19970902T090000', rules: ['FREQ=DAILY;COUNT=10'], expected: dates('1997-09:2-11') },
  {
    title: 'daily until December 24',
    start: '19970902T090000',
    rules: ['FREQ=DAILY;UNTIL=19971224T000000Z'],
    expected: dates('1997-09:2-30;1997-10:1-31;1997-11:1-30;1997-12:1-23'),
  },
  {
    title: 'every other day',
    start: '19970902T090000',
    rules: ['FREQ=DAILY;INTERVAL=2'],
    expected: dates('1997-09:2-30/2;1997-10:2-30/2;1997-11:1-29/2;1997-12:1,3'),
    open: true,
  },
  {
    title: 'every 10 days, 5 occurrences',
    start: '19970902T090000',
    rules: ['FREQ=DAILY;INTERVAL=10;COUNT=5'],
    expected: dates('1997-09:2,12,22;1997-10:2,12'),
  },
  {
    title: 'every day in January for 3 years',
    start: '19980101T090000',
    rules: [
      'FREQ=YEARLY;UNTIL=20000131T140000Z;BYMONTH=1;BYDAY=SU,MO,TU,WE,TH,FR,SA',
      'FREQ=DAILY;UNTIL=20000131T140000Z;BYMONTH=1',
    ],
    expected: dates('1998-01:1-31;1999-01:1-31;2000-01:1-31'),
  },
  {
    title: 'weekly for 10',
    start: '19970902T090000',
    rules: ['FREQ=WEEKLY;COUNT=10'],
    expected: dates('1997-09:2-30/7;1997-10:7-28/7;1997-11:4'),
  },
  {
    title: 'weekly until December 24',
    start: '19970902T090000',
    rules: ['FREQ=WEEKLY;UNTIL=19971224T000000Z'],
    expected: dates('1997-09:2-30/7;1997-10:7-28/7;1997-11:4-25/7;1997-12:2-23/7'),
  },
  {
    title: 'every other week',
    start: '19970902T090000',
    rules: ['FREQ=WEEKLY;INTERVAL=2;WKST=SU'],
    expected: dates('1997-09:2,16,30;1997-10:14,28;1997-11:11,25;1997-12:9,23;1998-01:6,20;1998-02:3,17'),
    open: true,
  },
  {
    title: 'Tuesday and Thursday for five weeks',
    start: '19970902T090000',
    rules: ['FREQ=WEEKLY;UNTIL=19971007T000000Z;WKST=SU;BYDAY=TU,TH', 'FREQ=WEEKLY;COUNT=10;WKST=SU;BYDAY=TU,TH'],
    expected: dates('1997-09:2,4,9,11,16,18,23,25,30;1997-10:2'),
  },
  {
    title: 'every other week on Monday, Wednesday and Friday',
    start: '19970901T090000',
    rules: ['FREQ=WEEKLY;INTERVAL=2;UNTIL=19971224T000000Z;WKST=SU;BYDAY=MO,WE,FR'],
    expected: dates(
      '1997-09:1,3,5,15,17,19,29;1997-10:1,3,13,15,17,27,29,31;1997-11:10,12,14,24,26,28;1997-12:8,10,12,22',
    ),
  },
  {
    title: 'every other week on Tuesday and Thursday, 8 occurrences',
    start: '19970902T090000',
    rules: ['FREQ=WEEKLY;INTERVAL=2;COUNT=8;WKST=SU;BYDAY=TU,TH'],
    expected: dates('1997-09:2,4,16,18,30;1997-10:2,14,16'),
  },
  {
    title: 'monthly on the first Friday for 10',
    start: '19970905T090000',
    rules: ['FREQ=MONTHLY;COUNT=10;BYDAY=1FR'],
    expected: dates(
      '1997-09:5;1997-10:3;1997-11:7;1997-12:5;1998-01:2;1998-02:6;1998-03:6;1998-04:3;1998-05:1;1998-06:5',
    ),
  },
  {
    title: 'monthly on the first Friday until December 24',
    start: '19970905T090000',
    rules: ['FREQ=MONTHLY;UNTIL=19971224T000000Z;BYDAY=1FR'],
    expected: dates('1997-09:5;1997-10:3;1997-11:7;1997-12:5'),
  },
  {
    title: 'every other month on the first and last Sunday',
    start: '19970907T090000',
    rules: ['FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU'],
    expected: dates('1997-09:7,28;1997-11:2,30;1998-01:4,25;1998-03:1,29;1998-05:3,31'),
  },
  {
    title: 'second-to-last Monday for 6 months',
    start: '19970922T090000',
    rules: ['FREQ=MONTHLY;COUNT=6;BYDAY=-2MO'],
    expected: dates('1997-09:22;1997-10:20;1997-11:17;1997-12:22;1998-01:19;1998-02:16'),
  },
  {
    title: 'third-to-last day of the month',
    start: '19970928T090000',
    rules: ['FREQ=MONTHLY;BYMONTHDAY=-3'],
    expected: dates('1997-09:28;1997-10:29;1997-11:28;1997-12:29;1998-01:29;1998-02:26'),
    open: true,
  },
  {
    title: 'the 2nd and 15th for 10',
    start: '19970902T090000',
    rules: ['FREQ=MONTHLY;COUNT=10;BYMONTHDAY=2,15'],
    expected: dates('1997-09:2,15;1997-10:2,15;1997-11:2,15;1997-12:2,15;1998-01:2,15'),
  },
  {
    title: 'the first and last day for 10',
    start: '19970930T090000',
    rules: ['FREQ=MONTHLY;COUNT=10;BYMONTHDAY=1,-1'],
    expected: dates('1997-09:30;1997-10:1,31;1997-11:1,30;1997-12:1,31;1998-01:1,31;1998-02:1'),
  },
  {
    title: 'every 18 months on the 10th to 15th',
    start: '19970910T090000',
    rules: ['FREQ=MONTHLY;INTERVAL=18;COUNT=10;BYMONTHDAY=10,11,12,13,14,15'],
    expected: dates('1997-09:10-15;1999-03:10-13'),
  },
  {
    title: 'every Tuesday, every other month',
    start: '19970902T090000',
    rules: ['FREQ=MONTHLY;INTERVAL=2;BYDAY=TU'],
    expected: dates('1997-09:2-30/7;1997-11:4-25/7;1998-01:6-27/7;1998-03:3-31/7'),
    open: true,
  },
  {
    title: 'yearly in June and July for 10',
    start: '19970610T090000',
    rules: ['FREQ=YEARLY;COUNT=10;BYMONTH=6,7'],
    expected: [1997, 1998, 1999, 2000, 2001].flatMap((y) => dates(`${y}-06:10;${y}-07:10`)),
  },
  {
    title: 'every other year in January to March for 10',
    start: '19970310T090000',
    rules: ['FREQ=YEARLY;INTERVAL=2;COUNT=10;BYMONTH=1,2,3'],
    expected: [...dates('1997-03:10'), ...[1999, 2001, 2003].flatMap((y) => dates(`${y}-01:10;${y}-02:10;${y}-03:10`))],
  },
  {
    title: 'every third year on days 1, 100 and 200',
    start: '19970101T090000',
    rules: ['FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200'],
    expected: dates(
      '1997-01:1;1997-04:10;1997-07:19;2000-01:1;2000-04:9;2000-07:18;2003-01:1;2003-04:10;2003-07:19;2006-01:1',
    ),
  },
  {
    title: 'every 20th Monday of the year',
    start: '19970519T090000',
    rules: ['FREQ=YEARLY;BYDAY=20MO'],
    expected: dates('1997-05:19;1998-05:18;1999-05:17'),
    open: true,
  },
  {
    title: 'Monday of week 20',
    start: '19970512T090000',
    rules: ['FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO'],
    expected: dates('1997-05:12;1998-05:11;1999-05:17'),
    open: true,
  },
  {
    title: 'every Thursday in March',
    start: '19970313T090000',
    rules: ['FREQ=YEARLY;BYMONTH=3;BYDAY=TH'],
    expected: dates('1997-03:13,20,27;1998-03:5,12,19,26;1999-03:4,11,18,25'),
    open: true,
  },
  {
    title: 'every Thursday in June, July and August',
    start: '19970605T090000',
    rules: ['FREQ=YEARLY;BYDAY=TH;BYMONTH=6,7,8'],
    expected: dates(
      '1997-06:5-26/7;1997-07:3-31/7;1997-08:7-28/7;1998-06:4-25/7;1998-07:2-30/7;1998-08:6-27/7;' +
        '1999-06:3-24/7;1999-07:1-29/7;1999-08:5-26/7',
    ),
    open: true,
  },
  {
    title: 'every Friday the 13th',
    start: '19970902T090000',
    extra: ['EXDATE;TZID=America/New_York:19970902T090000'],
    rules: ['FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13'],
    expected: dates('1998-02:13;1998-03:13;1998-11:13;1999-08:13;2000-10:13'),
    open: true,
  },
  {
    title: 'the first Saturday after the first Sunday',
    start: '19970913T090000',
    rules: ['FREQ=MONTHLY;BYDAY=SA;BYMONTHDAY=7,8,9,10,11,12,13'],
    expected: dates(
      '1997-09:13;1997-10:11;1997-11:8;1997-12:13;1998-01:10;1998-02:7;1998-03:7;1998-04:11;1998-05:9;1998-06:13',
    ),
    open: true,
  },
  {
    title: 'U.S. Presidential Election day',
    start: '19961105T090000',
    rules: ['FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8'],
    expected: dates('1996-11:5;2000-11:7;2004-11:2'),
    open: true,
  },
  {
    title: 'the third Tuesday, Wednesday or Thursday, 3 months',
    start: '19970904T090000',
    rules: ['FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3'],
    expected: dates('1997-09:4;1997-10:7;1997-11:6'),
  },
  {
    title: 'the second-to-last weekday',
    start: '19970929T090000',
    rules: ['FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2'],
    expected: dates('1997-09:29;1997-10:30;1997-11:27;1997-12:30;1998-01:29;1998-02:26;1998-03:30'),
    open: true,
  },
  {
    // The RFC lists 15:00 as well, but 15:00 EDT is 19:00Z, after UNTIL=17:00Z (a known erratum of the example).
    title: 'every 3 hours from 9:00 until 17:00Z',
    start: '19970902T090000',
    rules: ['FREQ=HOURLY;INTERVAL=3;UNTIL=19970902T170000Z'],
    expected: times('1997-09-02', '09:00,12:00'),
  },
  {
    title: 'every 15 minutes for 6',
    start: '19970902T090000',
    rules: ['FREQ=MINUTELY;INTERVAL=15;COUNT=6'],
    expected: times('1997-09-02', '09:00,09:15,09:30,09:45,10:00,10:15'),
  },
  {
    title: 'every hour and a half for 4',
    start: '19970902T090000',
    rules: ['FREQ=MINUTELY;INTERVAL=90;COUNT=4'],
    expected: times('1997-09-02', '09:00,10:30,12:00,13:30'),
  },
  {
    title: 'every 20 minutes from 9:00 to 16:40',
    start: '19970902T090000',
    rules: [
      'FREQ=DAILY;BYHOUR=9,10,11,12,13,14,15,16;BYMINUTE=0,20,40',
      'FREQ=MINUTELY;INTERVAL=20;BYHOUR=9,10,11,12,13,14,15,16',
    ],
    expected: [...twentyMinutes('1997-09-02'), ...twentyMinutes('1997-09-03')],
    open: true,
  },
  {
    title: 'WKST=MO',
    start: '19970805T090000',
    rules: ['FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO'],
    expected: dates('1997-08:5,10,19,24'),
  },
  {
    title: 'WKST=SU',
    start: '19970805T090000',
    rules: ['FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU'],
    expected: dates('1997-08:5,17,19,31'),
  },
  {
    title: 'February 30 is ignored',
    start: '20070115T090000',
    rules: ['FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5'],
    expected: dates('2007-01:15,30;2007-02:15;2007-03:15,30'),
  },
]

describe('RFC 5545 §3.8.5.3 examples', () => {
  for (const g of GOLDENS)
    for (const rule of g.rules)
      it(`${g.title}: ${rule}`, () => {
        const event = eventOf(`DTSTART;TZID=${NY}:${g.start}`, `RRULE:${rule}`, ...(g.extra ?? []))
        const got = take(event, g.open ? g.expected.length : Number.POSITIVE_INFINITY)
        assert.deepEqual(ids(got), g.expected)
        for (const i of got) assert.equal(i.utcStart, intlTimeZones.toUtc(NY, i.recurrenceId as string))
      })
})
