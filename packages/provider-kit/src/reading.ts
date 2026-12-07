import { READING_STATES, type Plan, type Reading, type ReadingState } from './types.js'

const stamp = (now?: Date): string => (now ?? new Date()).toISOString()

export const ok = <T>(value: T, now?: Date): Reading<T> => ({ state: 'ok', value, readAt: stamp(now) })

export const check = <T>(reason: string, value?: T, now?: Date): Reading<T> =>
  value === undefined
    ? { state: 'check', reason, readAt: stamp(now) }
    : { state: 'check', reason, value, readAt: stamp(now) }

export const failed = (reason: string, now?: Date): Reading<never> => ({ state: 'failed', reason, readAt: stamp(now) })

// A read that could not be made. Always has a reason and never a value.
export const unknown = (reason: string, now?: Date): Reading<never> => ({ state: 'unknown', reason, readAt: stamp(now) })

// Returns what is wrong with a reading, or an empty list when it is fine.
export function readingProblems(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return ['not an object']
  const r = value as Record<string, unknown>
  const problems: string[] = []
  if (!READING_STATES.includes(r.state as ReadingState)) problems.push('state is not ok, check, failed or unknown')
  if (typeof r.readAt !== 'string' || Number.isNaN(Date.parse(r.readAt))) problems.push('readAt is not an ISO time')
  if (r.state !== 'ok' && (typeof r.reason !== 'string' || r.reason.trim() === '')) problems.push('a reading that is not ok needs a reason')
  if ((r.state === 'unknown' || r.state === 'failed') && r.value !== undefined) problems.push('an unknown or failed reading must not carry a value')
  if (r.state === 'ok' && r.value === undefined) problems.push('an ok reading needs a value')
  return problems
}

export const isReading = (value: unknown): value is Reading => readingProblems(value).length === 0

export function planProblems(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return ['not an object']
  const p = value as Record<string, unknown>
  const problems: string[] = []
  if (p.kind !== 'plan') problems.push('kind is not "plan"')
  if (typeof p.action !== 'string' || p.action === '') problems.push('action is missing')
  if (typeof p.summary !== 'string' || p.summary.trim() === '') problems.push('summary is missing')
  if (!Array.isArray(p.steps) || p.steps.length === 0 || p.steps.some((s) => typeof s !== 'string' || s === ''))
    problems.push('steps must be a non-empty list of text')
  if (typeof p.reversible !== 'boolean') problems.push('reversible must be true or false')
  return problems
}

export const isPlan = (value: unknown): value is Plan => planProblems(value).length === 0
