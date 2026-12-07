const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 }

export const DEFAULT_STALE_AFTER = '5m'

// '30s', '5m' and '1h' are accepted. Returns undefined for anything else.
export function parseDuration(text: unknown): number | undefined {
  if (typeof text !== 'string') return undefined
  const m = /^([1-9][0-9]*)([smh])$/.exec(text)
  return m ? Number(m[1]) * (UNITS[m[2] as string] as number) : undefined
}
