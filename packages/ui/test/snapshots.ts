import type { Snapshot } from '@extantape/parity-core'
import { inject } from 'vitest'

// A copy of a fixture snapshot, safe to change. `later` is the same readings 20 minutes on, past the stale limit.
export const fixtureNow = new Date(inject('fixtures').now)
export const LATER_MS = 20 * 60 * 1000

export async function fixtureSnapshot(now: Date = fixtureNow): Promise<Snapshot> {
  const f = inject('fixtures')
  return structuredClone(now.getTime() === fixtureNow.getTime() ? f.fresh : f.later)
}
