import { describe, expect, it } from 'vitest'
import { buildTheme, checkTheme, contrastRatio, DEFAULT_PRIMARY, ensureContrast, parseHex, themeCss } from '../src/index.js'

describe('contrast', () => {
  it('matches the WCAG reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5)
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2)
  })
  it('moves a colour until it passes, and leaves a passing one alone', () => {
    expect(ensureContrast('#aaaaaa', '#ffffff', 4.5)).not.toBe('#aaaaaa')
    expect(contrastRatio(ensureContrast('#aaaaaa', '#ffffff', 4.5), '#ffffff')).toBeGreaterThanOrEqual(4.5)
    expect(ensureContrast('#000000', '#ffffff', 4.5)).toBe('#000000')
  })
  it('refuses a colour it cannot read', () => {
    expect(() => parseHex('green')).toThrow(/not a hex colour/)
  })
})

describe('themes meet WCAG 2.2 AA', () => {
  const colours: [string, string | undefined][] = [
    ['the neutral default', undefined],
    ['a sample brand green', '#2f6f5e'],
    ['a pale yellow', '#ffe08a'],
    ['a very dark navy', '#0a1a3a'],
    ['a saturated red', '#ff2a2a'],
  ]
  for (const [name, colour] of colours) {
    it(`checks every text, chip, border and focus pairing for ${name}`, () => {
      const results = checkTheme(buildTheme(colour))
      expect(results.length).toBeGreaterThanOrEqual(28)
      const bad = results.filter((r) => !r.pass).map((r) => `${r.name} ${r.ratio.toFixed(2)} < ${r.min}`)
      expect(bad).toEqual([])
    })
  }
  it('fails when a pairing is under the minimum', () => {
    const theme = buildTheme()
    theme.light.muted = '#cccccc'
    expect(checkTheme(theme).some((r) => !r.pass && r.name.includes('muted'))).toBe(true)
  })
  it('falls back to the neutral default for an unreadable colour', () => {
    expect(buildTheme('not a colour').primary).toBe(DEFAULT_PRIMARY)
  })
  it('keeps the brand colour on the button and writes light and dark variables', () => {
    const t = buildTheme('#2f6f5e')
    expect(t.light.primary).toBe('#2f6f5e')
    const css = themeCss(t)
    expect(css).toContain('--parity-primary:#2f6f5e')
    expect(css).toContain('prefers-color-scheme: dark')
    expect(css).toContain('[data-theme="dark"]')
  })
})
