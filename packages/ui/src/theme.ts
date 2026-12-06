import { contrastRatio, ensureContrast, parseHex, readableOn } from './contrast.js'

// Neutral surfaces in the spacing and type scale of Payload's admin, with none of its colours or logo.
export const DEFAULT_PRIMARY = '#3d5a80'

export interface Palette {
  bg: string
  surface: string
  surfaceAlt: string
  border: string
  text: string
  muted: string
  accent: string // links and the focus ring, on surface
  primary: string // button background
  onPrimary: string
  ok: string
  okBg: string
  check: string
  checkBg: string
  failed: string
  failedBg: string
  unknown: string
  unknownBg: string
}

export interface Theme {
  primary: string
  light: Palette
  dark: Palette
}

export interface Pairing {
  name: string
  fg: string
  bg: string
  min: number
}

export interface PairingResult extends Pairing {
  ratio: number
  pass: boolean
}

// Text needs 4.5. Borders and focus rings need 3 (WCAG 2.2 non-text contrast).
const TEXT = 4.5
const GRAPHIC = 3

function palette(primary: string, mode: 'light' | 'dark'): Palette {
  const light = mode === 'light'
  const bg = light ? '#f4f5f7' : '#14161a'
  const surface = light ? '#ffffff' : '#1d2026'
  const surfaceAlt = light ? '#eceef2' : '#262a32'
  const text = light ? '#16181d' : '#eceef2'
  const base = [bg, surface, surfaceAlt].reduce((c, b) => ensureContrast(c, b, TEXT), primary)
  // The button keeps the brand colour. Its text is black or white, whichever reads better.
  const button = primary
  const chip = (fgLight: string, bgLight: string, fgDark: string, bgDark: string): [string, string] => [
    ensureContrast(light ? fgLight : fgDark, light ? bgLight : bgDark, TEXT),
    light ? bgLight : bgDark,
  ]
  const [ok, okBg] = chip('#14532d', '#dcf3e4', '#8fe0ab', '#163b25')
  const [check, checkBg] = chip('#6b4300', '#fdf0cc', '#f2cb72', '#3f3010')
  const [failed, failedBg] = chip('#8a1c1c', '#fde2e2', '#ffadad', '#451a1a')
  const [unknown, unknownBg] = chip('#3d4350', '#e6e8ed', '#c3c8d3', '#2f343e')
  return {
    bg,
    surface,
    surfaceAlt,
    border: ensureContrast(light ? '#8a909c' : '#7b8290', surface, GRAPHIC),
    text,
    muted: ensureContrast(light ? '#4d5460' : '#aab0bc', surfaceAlt, TEXT),
    accent: base,
    primary: button,
    onPrimary: readableOn(button),
    ok,
    okBg,
    check,
    checkBg,
    failed,
    failedBg,
    unknown,
    unknownBg,
  }
}

// Builds light and dark themes from one brand colour. A missing or unreadable colour falls back to the neutral default.
export function buildTheme(primary?: string): Theme {
  let p = DEFAULT_PRIMARY
  if (primary) {
    try {
      parseHex(primary)
      p = primary
    } catch {
      p = DEFAULT_PRIMARY
    }
  }
  return { primary: p, light: palette(p, 'light'), dark: palette(p, 'dark') }
}

export function pairings(p: Palette): Pairing[] {
  const out: Pairing[] = [
    { name: 'text on page', fg: p.text, bg: p.bg, min: TEXT },
    { name: 'text on surface', fg: p.text, bg: p.surface, min: TEXT },
    { name: 'muted text on surface', fg: p.muted, bg: p.surface, min: TEXT },
    { name: 'muted text on alternate surface', fg: p.muted, bg: p.surfaceAlt, min: TEXT },
    { name: 'text on alternate surface', fg: p.text, bg: p.surfaceAlt, min: TEXT },
    { name: 'link on surface', fg: p.accent, bg: p.surface, min: TEXT },
    { name: 'link on page', fg: p.accent, bg: p.bg, min: TEXT },
    { name: 'button text on button', fg: p.onPrimary, bg: p.primary, min: TEXT },
    { name: 'focus ring on surface', fg: p.accent, bg: p.surface, min: GRAPHIC },
    { name: 'border on surface', fg: p.border, bg: p.surface, min: GRAPHIC },
  ]
  for (const s of ['ok', 'check', 'failed', 'unknown'] as const)
    out.push({ name: `${s} chip text`, fg: p[s], bg: p[`${s}Bg` as const], min: TEXT })
  return out
}

// Checks every text and chip pairing in both themes. Anything under its minimum has `pass: false`.
export function checkTheme(theme: Theme): PairingResult[] {
  return (['light', 'dark'] as const).flatMap((mode) =>
    pairings(theme[mode]).map((p) => {
      const ratio = contrastRatio(p.fg, p.bg)
      return { ...p, name: `${mode}: ${p.name}`, ratio, pass: ratio >= p.min }
    }),
  )
}

const vars = (p: Palette): string =>
  Object.entries(p)
    .map(([k, v]) => `--parity-${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}:${v};`)
    .join('')

// CSS variables for both themes. The dark theme follows the system unless data-theme says otherwise.
export function themeCss(theme: Theme): string {
  return [
    `.parity{${vars(theme.light)}}`,
    `@media (prefers-color-scheme: dark){.parity:not([data-theme="light"]){${vars(theme.dark)}}}`,
    `.parity[data-theme="dark"]{${vars(theme.dark)}}`,
  ].join('\n')
}
