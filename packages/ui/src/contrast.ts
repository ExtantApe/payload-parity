// WCAG 2.2 contrast on sRGB hex colours. Pure functions, no DOM.

export type Rgb = [number, number, number]

export function parseHex(hex: string): Rgb {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) throw new Error(`"${hex}" is not a hex colour like #2f6f5e`)
  let h = m[1]!
  if (h.length === 3) h = [...h].map((c) => c + c).join('')
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb
}

export function toHex([r, g, b]: Rgb): string {
  return '#' + [r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')
}

export function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

// Mixes two colours. `amount` is how much of `b` goes in, from 0 to 1.
export function mix(a: string, b: string, amount: number): string {
  const x = parseHex(a)
  const y = parseHex(b)
  return toHex(x.map((v, i) => v + (y[i]! - v) * amount) as Rgb)
}

// Moves `fg` toward black or white, whichever way meets `min` against `bg`, in as small a step as it can.
export function ensureContrast(fg: string, bg: string, min: number): string {
  if (contrastRatio(fg, bg) >= min) return fg
  const target = luminance(bg) > 0.4 ? '#000000' : '#ffffff'
  for (let i = 1; i <= 100; i++) {
    const c = mix(fg, target, i / 100)
    if (contrastRatio(c, bg) >= min) return c
  }
  return target
}

// Black or white text, whichever reads better on `bg`.
export function readableOn(bg: string): string {
  return contrastRatio('#ffffff', bg) >= contrastRatio('#000000', bg) ? '#ffffff' : '#000000'
}
