import { fireEvent, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { ok, unknown, failed } from '@extantape/parity-provider-kit'
import type { Snapshot } from '@extantape/parity-core'
import { describe, expect, it, vi } from 'vitest'
import { Overview, type EnvironmentView } from '../src/index.js'
import { LATER_MS, fixtureNow, fixtureSnapshot } from './snapshots.js'

const view = (snapshot: Snapshot, site?: string) => render(<Overview snapshot={snapshot} {...(site ? { site } : {})} timeZone="UTC" />)
const column = (name: string) => screen.getByRole('region', { name })

describe('the single-tenant fixture', () => {
  it('shows one column per environment in order, with version and short commit', async () => {
    view(await fixtureSnapshot())
    const names = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(names.slice(0, 3)).toEqual(['dev', 'test', 'prod'])
    expect(within(column('test')).getByText('1.4.2').tagName).toBe('CODE')
    expect(within(column('test')).getByText('b17e5a2')).toBeTruthy()
    expect(within(column('prod')).getByText('a9d3f00')).toBeTruthy()
  })

  it('has one H1, then H2s, and names every region', async () => {
    const { container } = view(await fixtureSnapshot())
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(container.querySelectorAll('h3,h4,h5,h6')).toHaveLength(0)
    for (const el of container.querySelectorAll('section,main,footer')) {
      expect(el.getAttribute('aria-labelledby') ?? el.getAttribute('aria-label')).toBeTruthy()
    }
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-labelledby') !== null)).not.toContain(false)
  })

  it('shows CI, the last deploy with its full time in a title, and health', async () => {
    view(await fixtureSnapshot())
    const test = column('test')
    expect(within(test).getByText(/passing, run/)).toBeTruthy()
    const when = within(test).getByText('20 h ago')
    expect(when.tagName).toBe('TIME')
    expect(when.getAttribute('title')).toContain('14 Jan 2026')
    expect(within(column('dev')).getByText('20 min ago')).toBeTruthy()
    expect(within(column('prod')).getByText('200 in 97 ms')).toBeTruthy()
  })

  it('counts the changes waiting, lists them on request and says Nothing waiting at zero', async () => {
    const onList = vi.fn()
    const snap = await fixtureSnapshot()
    render(<Overview snapshot={snap} timeZone="UTC" onListWaiting={onList} />)
    const dev = column('dev')
    expect(within(dev).getByText('3 changes waiting for next environment (test)')).toBeTruthy()
    expect(within(column('test')).getByText('1 change waiting for next environment (prod)')).toBeTruthy()
    await userEvent.click(within(dev).getByRole('button', { name: /List changes/ }))
    expect(onList).toHaveBeenCalledWith({ site: 'meadow-notes', environment: 'dev', count: 3 })

    const zero = structuredClone(snap)
    zero.sites[0]!.environments[0]!.waiting = ok({ count: 0 }, fixtureNow)
    view(zero)
    expect(screen.getByText('Nothing waiting')).toBeTruthy()
    expect(screen.queryByText(/0 changes/)).toBeNull()
  })

  it('shows no waiting row on the last environment unless the snapshot has a behind count', async () => {
    const snap = await fixtureSnapshot()
    const { unmount } = view(snap)
    expect(within(column('prod')).queryByText('Behind')).toBeNull()
    unmount()
    const withBehind = structuredClone(snap)
    ;(withBehind.sites[0]!.environments[2] as EnvironmentView).behind = ok({ count: 2 }, fixtureNow)
    view(withBehind)
    expect(within(column('prod')).getByText('Behind')).toBeTruthy()
    expect(within(column('prod')).getByText('2 changes behind')).toBeTruthy()
  })

  it('gives the release plan one details block per cycle: current open, planned and past closed', async () => {
    view(await fixtureSnapshot())
    const plan = column('Release plan')
    const blocks = plan.querySelectorAll('details')
    expect(blocks).toHaveLength(4)
    expect([...blocks].map((b) => b.open)).toEqual([true, false, false, false])
    expect(within(plan).getByText('Current cycle: 1.4.2')).toBeTruthy()
    expect(within(plan).getByText(/dates for this cycle are a guess/)).toBeTruthy()
  })

  it('lists versions newest first and keeps eight rows before Show older', async () => {
    const snap = await fixtureSnapshot()
    snap.sites[0]!.releasePlan = ok({ current: '1.4.2', history: Array.from({ length: 12 }, (_, i) => `1.3.${11 - i}`) }, fixtureNow)
    view(snap)
    const table = within(column('Versions')).getByRole('table')
    let rows = within(table).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(8)
    expect(within(rows[0]!).getByText('1.5.0-dev.3')).toBeTruthy()
    expect(within(rows[1]!).getByText('1.4.2')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /Show older/ }))
    rows = within(table).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(15)
    expect(screen.queryByRole('button', { name: /Show older/ })).toBeNull()
  })

  it('prints the read time and calls onRefresh', async () => {
    const onRefresh = vi.fn()
    render(<Overview snapshot={await fixtureSnapshot()} timeZone="UTC" onRefresh={onRefresh} />)
    expect(screen.getByText(/Read at/).textContent).toBe('Read at 12:00')
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledOnce()
  })
})

describe('state chips on the screen', () => {
  it('shows the reason of an unknown reading and never a zero or a blank', async () => {
    view(await fixtureSnapshot())
    const health = within(column('test')).getByText('Health').parentElement!
    expect(within(health).getByText('Unknown')).toBeTruthy()
    expect(health.textContent).toMatch(/no health address/i)
    expect(health.textContent).not.toMatch(/\b0 ms\b/)
  })

  it('shows Check on every reading once the snapshot is older than the stale limit', async () => {
    const later = await fixtureSnapshot(new Date(fixtureNow.getTime() + LATER_MS))
    view(later)
    const dev = column('dev')
    expect(within(dev).getAllByText('Check').length).toBeGreaterThanOrEqual(4)
    expect(within(dev).queryByText('OK')).toBeNull()
    expect(within(dev).getAllByText(/last read/).length).toBeGreaterThan(0)
    // The value is still there next to the chip.
    expect(within(dev).getByText('1.5.0-dev.3')).toBeTruthy()
  })

  it('shows Check for an ok reading that is past stale even when the snapshot did not mark it', async () => {
    const snap = await fixtureSnapshot()
    snap.sites[0]!.environments[0]!.health = ok({ up: true, statusCode: 200, ms: 50 }, new Date(fixtureNow.getTime() - 3_600_000))
    view(snap)
    const health = within(column('dev')).getByText('Health').parentElement!
    expect(within(health).getByText('Check')).toBeTruthy()
  })

  it('shows Failed with the reason, and Down for a health failure', async () => {
    const snap = await fixtureSnapshot()
    const e = snap.sites[0]!.environments
    e[0]!.ci = failed('the CI service refused the request', fixtureNow)
    e[1]!.health = ok({ up: false, statusCode: 503 }, fixtureNow)
    view(snap)
    const ci = within(column('dev')).getByText('CI').parentElement!
    expect(within(ci).getByText('Failed')).toBeTruthy()
    expect(within(ci).getByText('the CI service refused the request')).toBeTruthy()
    expect(within(column('test')).getByText('Down, status 503')).toBeTruthy()
  })

  it('gives an unknown version a reason and no value', async () => {
    const snap = await fixtureSnapshot()
    snap.sites[0]!.environments[0]!.version = unknown('the host did not answer', fixtureNow)
    view(snap)
    const row = within(column('dev')).getByText('Version').parentElement!
    expect(within(row).getByText('the host did not answer')).toBeTruthy()
    expect(row.querySelector('code')).toBeNull()
  })

  it('gives every chip an icon and a fixed width class', async () => {
    const { container } = view(await fixtureSnapshot())
    for (const chip of container.querySelectorAll('.chip')) {
      expect(chip.querySelector('svg[aria-hidden="true"]')).toBeTruthy()
      expect(chip.textContent).toMatch(/^(OK|Check|Failed|Unknown)$/)
    }
    expect(container.querySelector('style')!.textContent).toMatch(/\.chip\{[^}]*width:84px/)
  })
})

describe('the multi-tenant fixture', () => {
  it('shows tenants under each environment with their own health', async () => {
    view(await fixtureSnapshot(), 'harbor-and-pine')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('harbor-and-pine')
    const prod = column('prod')
    expect(within(prod).getByText('Tenants (2)')).toBeTruthy()
    const items = within(prod).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]!).getByText('OK')).toBeTruthy()
  })

  it('shows an unknown release plan with its reason', async () => {
    view(await fixtureSnapshot(), 'harbor-and-pine')
    const plan = column('Release plan')
    expect(within(plan).getByText('Unknown')).toBeTruthy()
    expect(within(plan).getByText('no plan provider is configured')).toBeTruthy()
    expect(plan.querySelectorAll('details')).toHaveLength(0)
  })

  it('shows Nothing waiting for the dev environment, which has none', async () => {
    view(await fixtureSnapshot(), 'harbor-and-pine')
    expect(within(column('dev')).getByText('Nothing waiting')).toBeTruthy()
  })
})

describe('keyboard and structure', () => {
  it('reaches every button and every summary by Tab, in reading order', async () => {
    const { container } = view(await fixtureSnapshot())
    const focusable = [...container.querySelectorAll<HTMLElement>('button, summary')]
    expect(focusable.length).toBeGreaterThanOrEqual(7)
    const seen: HTMLElement[] = []
    for (let i = 0; i < focusable.length; i++) {
      await userEvent.tab()
      seen.push(document.activeElement as HTMLElement)
    }
    expect(seen).toEqual(focusable)
    // No tabindex tricks: native controls only.
    expect(container.querySelectorAll('[tabindex]')).toHaveLength(0)
  })

  it('opens a details block when its summary is activated', async () => {
    view(await fixtureSnapshot())
    const summary = screen.getByText('Planned cycle: 1.5.0')
    const details = summary.closest('details')!
    expect(details.open).toBe(false)
    // jsdom does not turn Enter on a summary into a click, so this activates it by click. Native keyboard toggling is browser behaviour.
    await userEvent.click(summary)
    expect(details.open).toBe(true)
  })

  it('activates buttons with Enter and Space', async () => {
    const onRefresh = vi.fn()
    render(<Overview snapshot={await fixtureSnapshot()} onRefresh={onRefresh} />)
    const b = screen.getByRole('button', { name: 'Refresh' })
    b.focus()
    await userEvent.keyboard('{Enter}')
    await userEvent.keyboard(' ')
    expect(onRefresh).toHaveBeenCalledTimes(2)
  })

  it('stacks three-column groups under 1100 px, has no gradients and balances text', async () => {
    const { container } = view(await fixtureSnapshot())
    const css = container.querySelector('style')!.textContent!
    expect(css).toMatch(/@media \(max-width:1099px\)\{[^}]*grid-template-columns:minmax\(0,1fr\)/)
    expect(css).not.toMatch(/gradient/i)
    expect(css).toMatch(/text-wrap:balance/)
    expect(css).toMatch(/text-wrap:pretty/)
  })

  it('can leave the styles to the host page', async () => {
    const { container } = render(<Overview snapshot={await fixtureSnapshot()} inlineStyles={false} />)
    expect(container.querySelector('style')).toBeNull()
  })

  it('says so when the snapshot has no sites', () => {
    render(<Overview snapshot={{ generatedAt: fixtureNow.toISOString(), staleAfterMs: 1, sites: [] }} />)
    expect(screen.getByText('The snapshot has no sites.')).toBeTruthy()
    fireEvent.keyDown(document.body, { key: 'Tab' })
  })
})
