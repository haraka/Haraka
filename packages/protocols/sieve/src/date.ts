/** RFC 5260 date parts of an instant shown in a zone (`+hhmm`). */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** `+hhmm` → minutes east of UTC; null when malformed. */
export function zoneMinutes(zone: string): number | null {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(zone)
  if (!m) return null
  const minutes = Number(m[2]) * 60 + Number(m[3])
  return m[1] === '-' ? -minutes : minutes
}

export function zoneString(minutes: number): string {
  const abs = Math.abs(minutes)
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
}

export function datePart(ms: number, offsetMinutes: number, part: string): string | null {
  const d = new Date(ms + offsetMinutes * 60_000)
  const year = d.getUTCFullYear()
  const date = `${pad(year, 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  const zone = zoneString(offsetMinutes)
  switch (part.toLowerCase()) {
    case 'year':
      return pad(year, 4)
    case 'month':
      return pad(d.getUTCMonth() + 1)
    case 'day':
      return pad(d.getUTCDate())
    case 'date':
      return date
    case 'julian':
      // RFC 5260 §4.1: Modified Julian Day; 1858-11-17 is day 0
      return String(Math.floor((Date.UTC(year, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(1858, 10, 17)) / 86_400_000))
    case 'hour':
      return pad(d.getUTCHours())
    case 'minute':
      return pad(d.getUTCMinutes())
    case 'second':
      return pad(d.getUTCSeconds())
    case 'time':
      return time
    case 'iso8601':
      return `${date}T${time}${zone.slice(0, 3)}:${zone.slice(3)}`
    case 'std11':
      return `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${pad(year, 4)} ${time} ${zone}`
    case 'zone':
      return zone
    case 'weekday':
      return String(d.getUTCDay())
    default:
      return null
  }
}
