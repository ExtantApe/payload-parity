import { createServer as createHttpServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { withRedactedSecrets, type ResolvedConfig, type Snapshot } from '@extantape/parity-core'
import { buildTheme } from '@extantape/parity-ui'
import { renderPage } from './page.js'
import { compileTrustedNetworks, isLoopback } from './trust.js'

export { isTrusted } from './trust.js'

export interface ServerOptions {
  config: ResolvedConfig
  // Cached snapshots should already have been scrubbed when they were built.
  snapshotSource: () => Snapshot | Promise<Snapshot>
  host?: string
  port?: number
  trustedNetworks?: readonly string[]
  allowedHosts?: readonly string[]
  // The external origin when a reverse proxy terminates HTTPS.
  publicOrigin?: string
}

export type ParityServer = Omit<Server, 'listen'> & { listen(onListening?: () => void): ParityServer }

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
}
const SESSION_MODES = { trusted: 'read-only', remote: 'read-only' } as const
const TEXT = 'text/plain; charset=utf-8'

function send(res: ServerResponse, status: number, body = STATUS_CODES[status] ?? '', contentType = TEXT): void {
  res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function socketError(socket: Duplex, status: number, headers: Record<string, string> = {}): void {
  if (!socket.writable || ('bytesWritten' in socket && Number(socket.bytesWritten) > 0)) {
    socket.destroy()
    return
  }
  const message = STATUS_CODES[status] ?? 'Bad Request'
  const fields = {
    ...SECURITY_HEADERS,
    'X-Parity-Mode': 'read-only',
    'Content-Type': TEXT,
    'Content-Length': String(Buffer.byteLength(message)),
    Connection: 'close',
    ...headers,
  }
  socket.end([
    'HTTP/1.1 ' + status + ' ' + message,
    ...Object.entries(fields).map(([name, value]) => name + ': ' + value),
    '', message,
  ].join('\r\n'))
}

export function createServer({
  config, snapshotSource, host = '127.0.0.1', port = 3000,
  trustedNetworks = [], allowedHosts, publicOrigin,
}: ServerOptions): ParityServer {
  const networkBinding = !isLoopback(host)
  if (networkBinding && config.networkHosting !== true) {
    throw new Error('Enable network hosting in the config to bind outside loopback')
  }

  const externalOrigin = publicOrigin && URL.canParse(publicOrigin) ? new URL(publicOrigin) : undefined
  const validOrigin = externalOrigin?.protocol === 'https:' && externalOrigin.origin === publicOrigin
  if (networkBinding && !validOrigin) {
    throw new Error('Network hosting requires a reverse proxy with sign-in through an identity provider and an HTTPS publicOrigin (see docs/design.md)')
  }
  if (publicOrigin !== undefined && !validOrigin) {
    throw new Error('publicOrigin must be an HTTPS origin with no path')
  }
  if (networkBinding && !allowedHosts?.length) throw new Error('Set allowedHosts before binding outside loopback')

  const explicitHosts = allowedHosts && new Set(allowedHosts.map((name) => name.toLowerCase()))
  const isTrustedAddress = compileTrustedNetworks(trustedNetworks)
  const bindAuthority = host.includes(':') ? '[' + host.toLowerCase() + ']' : host.toLowerCase()
  const theme = buildTheme(config.branding.colors?.primary)
  let rendered: { snapshot: Snapshot; html: string } | undefined
  const server = createHttpServer({ maxHeaderSize: 16 * 1024, requireHostHeader: false })
  server.maxHeadersCount = 2000

  function allowedHost(req: IncomingMessage): string | undefined {
    const values = req.headersDistinct.host
    const authority = values?.length === 1 ? values[0]?.toLowerCase() : undefined
    if (!authority) return undefined
    const address = server.address()
    const actualPort = address && typeof address === 'object' ? address.port : port
    const hosts = explicitHosts ?? [bindAuthority + ':' + actualPort, '127.0.0.1:' + actualPort, 'localhost:' + actualPort]
    if (Array.isArray(hosts) ? hosts.includes(authority) : hosts.has(authority)) return authority
    return undefined
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = isTrustedAddress(req.socket.remoteAddress) ? 'trusted' : 'remote'
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    // Both trusted and remote sessions use the read-only mode in this slice.
    res.setHeader('X-Parity-Mode', SESSION_MODES[session])

    const authority = allowedHost(req)
    if (!authority) return send(res, 421)
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      return send(res, 405)
    }

    const path = req.url?.split('?', 1)[0]
    if (path === '/healthz') return send(res, 200, '{"ok":true}', 'application/json')
    if (path !== '/' && path !== '/api/snapshot') return send(res, 404)
    if (path === '/api/snapshot' && req.headers.origin !== undefined) {
      const localOrigin = new URL('http://' + authority).origin
      const expected = externalOrigin?.host === authority ? externalOrigin.origin : localOrigin
      if (req.headers.origin !== expected) return send(res, 403)
    }

    const snapshot = await withRedactedSecrets(snapshotSource)
    if (path === '/') {
      if (rendered?.snapshot !== snapshot) rendered = { snapshot, html: renderPage(snapshot, config.branding, theme) }
      return send(res, 200, rendered.html, 'text/html; charset=utf-8')
    }
    send(res, 200, JSON.stringify(snapshot), 'application/json')
  }

  function dispatch(req: IncomingMessage, res: ServerResponse): void {
    void handle(req, res).catch(() => send(res, 500))
  }

  server.on('request', dispatch)
  server.on('checkContinue', dispatch)
  server.on('checkExpectation', dispatch)
  server.on('connect', (req, socket) => {
    if (!allowedHost(req)) socketError(socket, 421)
    else socketError(socket, 405, { Allow: 'GET' })
  })
  server.on('clientError', (error: NodeJS.ErrnoException, socket) => {
    socketError(socket, error.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400)
  })

  const listen = server.listen.bind(server)
  return Object.assign(server, {
    listen(onListening?: () => void) {
      if (onListening !== undefined && typeof onListening !== 'function') {
        throw new TypeError('Set the host and port in createServer options')
      }
      return onListening ? listen({ host, port }, onListening) : listen({ host, port })
    },
  })
}
