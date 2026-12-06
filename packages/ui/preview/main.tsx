import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Overview, buildTheme } from '@extantape/parity-ui'
import type { Snapshot } from '@extantape/parity-core'
import data from './snapshots.json' with { type: 'json' }

const snaps = data as unknown as Record<string, Snapshot>

function Preview() {
  const [snap, setSnap] = useState('fresh')
  const [site, setSite] = useState('meadow-notes')
  const [mode, setMode] = useState<'system' | 'light' | 'dark'>('system')
  const [brand, setBrand] = useState(false)
  return (
    <>
      <form style={{ padding: '8px 24px', font: '13px system-ui', display: 'flex', gap: 16 }}>
        <label>Snapshot <select value={snap} onChange={(e) => setSnap(e.target.value)}>{Object.keys(snaps).map((k) => <option key={k}>{k}</option>)}</select></label>
        <label>Site <select value={site} onChange={(e) => setSite(e.target.value)}><option>meadow-notes</option><option>harbor-and-pine</option></select></label>
        <label>Theme <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}><option>system</option><option>light</option><option>dark</option></select></label>
        <label><input type="checkbox" checked={brand} onChange={(e) => setBrand(e.target.checked)} /> Sample brand colour</label>
      </form>
      <Overview snapshot={snaps[snap]!} site={site} mode={mode} theme={buildTheme(brand ? '#2f6f5e' : undefined)} onRefresh={() => setSnap(snap === 'fresh' ? 'later' : 'fresh')} />
    </>
  )
}

createRoot(document.getElementById('root')!).render(<Preview />)
