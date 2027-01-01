import type { Reading, ReadingState } from '@extantape/parity-provider-kit'

export type ChipState = ReadingState

export const CHIP_LABEL: Record<ChipState, string> = { ok: 'OK', check: 'Check', failed: 'Failed', unknown: 'Unknown' }
const SEVERITY: Record<ChipState, number> = { ok: 0, check: 1, unknown: 2, failed: 3 }

export const worst = (a: ChipState, b: ChipState): ChipState => (SEVERITY[a] >= SEVERITY[b] ? a : b)

// The state to show. A reading older than the stale limit shows Check, even when it was built by hand.
export function effectiveState(r: Reading, now: Date, staleAfterMs: number): ChipState {
  if (r.state === 'ok' || r.state === 'check') {
    const age = now.getTime() - Date.parse(r.readAt)
    if (Number.isNaN(age) || age > staleAfterMs) return 'check'
  }
  return r.state
}

// A shape as well as a colour: tick, triangle, cross, question mark.
const ICONS: Record<ChipState, string> = {
  ok: 'M2 6.5l3 3 5-6',
  check: 'M6 1.5l5 9H1z',
  failed: 'M2 2l8 8M10 2l-8 8',
  unknown: 'M4 4.5a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.6M6 10v.5',
}

export function StateChip({ state }: { state: ChipState }) {
  return (
    <span className={`chip chip-${state}`} data-state={state}>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d={ICONS[state]} />
      </svg>
      <span>{CHIP_LABEL[state]}</span>
    </span>
  )
}

// Why a reading is not plainly fine. Unknown always has one line, and never a blank or a zero.
export function reasonOf(r: Reading, shown: ChipState): string | null {
  if (shown === 'ok') return null
  if (r.reason) return r.reason
  if (shown === 'unknown') return 'No reason was given for this unknown reading'
  // The Failed chip already says a reading failed, so no line repeats it.
  return shown === 'check' ? 'This reading needs a look' : null
}
