import type { Branding, Snapshot } from '@extantape/parity-core'
import { buildTheme, Overview } from '@extantape/parity-ui'
import { renderToStaticMarkup } from 'react-dom/server'

export function renderPage(snapshot: Snapshot, branding: Branding, theme: ReturnType<typeof buildTheme>): string {
  const siteName = snapshot.sites[0]?.name
  const title = siteName ? branding.name + ' | ' + siteName : branding.name
  return '<!doctype html>' + renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
      </head>
      <body>
        <Overview snapshot={snapshot} theme={theme} now={new Date()} staticPage />
      </body>
    </html>,
  )
}
