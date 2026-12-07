import { buildTheme, themeCss, type Theme } from './theme.js'

// Layout in the spacing and type scale of Payload's admin: a 4 px grid, 13 to 24 px type, flat neutral surfaces.
// No gradients anywhere. Three-column groups stack under 1100 px.
const layout = `
.parity{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:13px;line-height:1.5;color:var(--parity-text);background:var(--parity-bg);padding:24px;box-sizing:border-box;min-width:900px}
.parity *,.parity *::before,.parity *::after{box-sizing:border-box}
.parity h1{font-size:24px;line-height:1.25;margin:0 0 16px;font-weight:600;text-wrap:balance}
.parity h2{font-size:16px;line-height:1.3;margin:0 0 8px;font-weight:600;text-wrap:balance}
.parity p,.parity li,.parity dd,.parity summary,.parity td,.parity th{text-wrap:pretty}
.parity code,.parity .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.parity .muted{color:var(--parity-muted)}
.parity .group{display:grid;gap:16px;margin-bottom:16px}
.parity .group.envs{grid-template-columns:repeat(var(--parity-cols,3),minmax(0,1fr))}
.parity .group.lower{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
@media (max-width:1099px){.parity .group.envs,.parity .group.lower{grid-template-columns:minmax(0,1fr)}}
.parity .card{background:var(--parity-surface);border:1px solid var(--parity-border);border-radius:4px;padding:16px}
.parity .row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0}
.parity .row .label{min-width:72px;color:var(--parity-muted)}
.parity .chip{display:inline-flex;align-items:center;gap:4px;width:84px;justify-content:center;padding:2px 0;border-radius:4px;font-weight:600;font-size:12px;border:1px solid currentColor;flex:none}
.parity .chip svg{width:12px;height:12px;flex:none}
.parity .chip-ok{color:var(--parity-ok);background:var(--parity-ok-bg)}
.parity .chip-check{color:var(--parity-check);background:var(--parity-check-bg)}
.parity .chip-failed{color:var(--parity-failed);background:var(--parity-failed-bg)}
.parity .chip-unknown{color:var(--parity-unknown);background:var(--parity-unknown-bg)}
.parity .reason{color:var(--parity-muted);flex:1 1 100%;margin:0}
.parity button{font:inherit;background:var(--parity-primary);color:var(--parity-on-primary);border:1px solid var(--parity-primary);border-radius:4px;padding:4px 12px;cursor:pointer}
.parity button.quiet{background:var(--parity-surface);color:var(--parity-accent);border-color:var(--parity-accent)}
.parity :focus-visible{outline:2px solid var(--parity-accent);outline-offset:2px}
.parity details{border-top:1px solid var(--parity-border);padding:8px 0}
.parity summary{cursor:pointer;font-weight:600}
.parity table{width:100%;border-collapse:collapse}
.parity th,.parity td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--parity-border)}
.parity th{color:var(--parity-muted);font-weight:600}
.parity ul.plain{list-style:none;margin:0;padding:0}
.parity footer{display:flex;align-items:center;gap:16px}
`

export function styleText(theme: Theme = buildTheme()): string {
  return `${themeCss(theme)}\n${layout}`
}
