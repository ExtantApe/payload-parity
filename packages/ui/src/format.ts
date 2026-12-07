// Small text helpers. Every one takes the clock as an argument, so output is the same on every run.

export function ago(iso: string, now: Date): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 'at an unreadable time'
  const s = Math.max(0, Math.round((now.getTime() - t) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} d ago`
}

export function fullTime(iso: string, timeZone?: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', ...(timeZone ? { timeZone } : {}) }).format(d)
}

export function clock(iso: string, timeZone?: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'an unreadable time'
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) }).format(d)
}

export const shortCommit = (c: string): string => c.slice(0, 7)

function parts(v: string): { core: number[]; pre: string | null } {
  const [core = '', pre] = v.replace(/^v/, '').split('-', 2)
  return { core: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre ?? null }
}

// Newest first. A prerelease sorts below the release it leads up to.
export function compareVersionsDesc(a: string, b: string): number {
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const d = (y.core[i] ?? 0) - (x.core[i] ?? 0)
    if (d !== 0) return d
  }
  if (x.pre === y.pre) return 0
  if (x.pre === null) return -1
  if (y.pre === null) return 1
  return y.pre.localeCompare(x.pre, 'en', { numeric: true })
}
