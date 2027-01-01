import { describe, expect, it } from 'vitest'
import { reasonOf } from '../src/chips.js'

const reading = (state: 'failed' | 'check' | 'unknown', reason?: string) => ({ state, readAt: '2027-01-01T00:00:00Z', ...(reason ? { reason } : {}) }) as Parameters<typeof reasonOf>[0]

describe('reasonOf', () => {
  it('adds no line to a failed reading with no reason, because the chip already says Failed', () => {
    expect(reasonOf(reading('failed'), 'failed')).toBeNull()
  })

  it('keeps a failed reading’s own reason, and still explains check and unknown', () => {
    expect(reasonOf(reading('failed', 'The host refused'), 'failed')).toBe('The host refused')
    expect(reasonOf(reading('check'), 'check')).toBe('This reading needs a look')
    expect(reasonOf(reading('unknown'), 'unknown')).toBe('No reason was given for this unknown reading')
  })
})
