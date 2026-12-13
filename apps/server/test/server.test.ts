import { once } from 'node:events'
import { Server } from 'node:http'
import { Duplex } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { buildSnapshot, loadConfig, loadTenants, readSite, resolveSecret } from '@extantape/parity-core'
import { buildTheme, themeCss } from '@extantape/parity-ui'
import { fixtureConfig, fixtureDir, fixtureNow } from '../../../fixtures/index.js'
import { createServer, isTrusted, type ServerOptions } from '../src/index.js'

const config = await loadConfig({
  ...fixtureConfig(),
  branding: { name: 'Test Pipeline', colors: { primary: '#2f6f5e' } },
})
const snapshot = buildSnapshot(config, Object.fromEntries(await Promise.all(config.sites.map(async (site) =>
  [site.name, await readSite(site, await loadTenants(site, { baseDir: fixtureDir }), fixtureNow)],
))), fixtureNow)

const port = 3000
const origin = 'http://localhost:' + port

// Send raw HTTP through Node's parser without binding a TCP socket.
async function exchange(server: ReturnType<typeof createServer>, input: string) {
  let wire = ''
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      wire += chunk.toString()
      done()
    },
  })
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' })
  const finished = once(socket, 'finish')
  server.emit('connection', socket)
  socket.push(input)
  await finished
  socket.destroy()
  const split = wire.indexOf('\r\n\r\n')
  const [status, ...lines] = wire.slice(0, split).split('\r\n')
  const headers = new Headers(lines.map((line): [string, string] => {
    const separator = line.indexOf(':')
    return [line.slice(0, separator), line.slice(separator + 1).trim()]
  }))
  return { status: Number(status?.split(' ')[1]), headers, text: async () => wire.slice(split + 4),
    json: async () => JSON.parse(wire.slice(split + 4)) }
}

function start(options: Partial<ServerOptions> = {}) {
  const server = createServer({ config, snapshotSource: () => snapshot, port, ...options })
  return {
    server,
    get: (path: string, options?: { method?: string; headers?: Record<string, string> }) => exchange(server, [
      (options?.method ?? 'GET') + ' ' + path + ' HTTP/1.1',
      'Connection: close',
      ...Object.entries({ Host: 'localhost:' + port, ...options?.headers }).map(([name, value]) => name + ': ' + value),
      '', '',
    ].join('\r\n')),
  }
}

const security = {
  'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-parity-mode': 'read-only',
}
function checkHeaders(headers: Headers) {
  for (const [name, value] of Object.entries(security)) expect(headers.get(name)).toBe(value)
  expect([...headers.keys()].filter((name) => name.startsWith('access-control-'))).toEqual([])
}

it('renders the branded Overview with one main and one h1, and no scripts', async () => {
  const { get } = start()
  const response = await get('/')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/html')
  checkHeaders(response.headers)
  const html = await response.text()
  expect(html.match(/<!doctype html>/gi)).toHaveLength(1)
  expect(html).toContain('<html lang="en">')
  expect(html).toContain('<title>Test Pipeline | ' + snapshot.sites[0]!.name + '</title>')
  expect(html.match(/<main\b/g)).toHaveLength(1)
  expect(html.match(/<h1\b/g)).toHaveLength(1)
  expect(html).toContain(themeCss(buildTheme('#2f6f5e')))
  expect(html).not.toMatch(/<script\b/i)
})

it('serves the latest snapshot and independent health status', async () => {
  let latest = snapshot
  const { get } = start({ snapshotSource: () => latest, trustedNetworks: ['127.0.0.1/32'] })
  for (const value of [snapshot, { ...snapshot, staleAfterMs: 123 }]) {
    latest = value
    const response = await get('/api/snapshot')
    expect(response.status).toBe(200)
    checkHeaders(response.headers)
    expect(await response.json()).toEqual(value)
  }
  const health = await get('/healthz')
  checkHeaders(health.headers)
  expect(await health.json()).toEqual({ ok: true })
})

it('rejects unknown routes and methods, including HEAD and preflight', async () => {
  const { get } = start()
  const missing = await get('/api/releases')
  expect(missing.status).toBe(404)
  checkHeaders(missing.headers)
  for (const method of ['POST', 'HEAD', 'OPTIONS']) {
    const response = await get('/healthz', { method })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET')
    checkHeaders(response.headers)
  }
})

it('requires network hosting and an explicit allowlist for a non-default binding', async () => {
  const options = { config, snapshotSource: () => snapshot, host: '0.0.0.0' }
  expect(() => createServer({ ...options, allowedHosts: ['example.test'] })).toThrow(/network hosting/i)
  const enabled = await loadConfig({ ...fixtureConfig(), networkHosting: true })
  expect(() => createServer({ ...options, config: enabled, allowedHosts: [] })).toThrow(/allowedHosts/)
  expect(createServer({ ...options, config: enabled, allowedHosts: ['example.test'] }).listening).toBe(false)
  await expect(loadConfig({ ...fixtureConfig(), networkHosting: 'true' })).rejects.toThrow(/networkHosting/)
})

it('passes the default loopback address and configured port to Node', () => {
  const listen = vi.spyOn(Server.prototype, 'listen').mockReturnThis()
  try {
    const { server } = start()
    server.listen()
    expect(listen).toHaveBeenCalledWith({ host: '127.0.0.1', port })
  } finally {
    listen.mockRestore()
  }
})

it('enforces the explicit Host allowlist', async () => {
  const { get } = start({ allowedHosts: ['example.test'] })
  for (const [Host, status] of [['', 421], ['attacker.test', 421], ['localhost:' + port, 421], ['example.test', 200]] as const) {
    const response = await get('/healthz', { headers: { Host } })
    expect(response.status).toBe(status)
    checkHeaders(response.headers)
  }
})

it('checks API Origin without sending CORS headers', async () => {
  const { get } = start()
  for (const [value, status] of [[origin, 200], ['https://elsewhere.test', 403], ['null', 403]] as const) {
    const response = await get('/api/snapshot', { headers: { Origin: value } })
    expect(response.status).toBe(status)
    checkHeaders(response.headers)
  }
})

it('recognizes the configured proxy origin and ignores forwarded origin headers', async () => {
  const { get } = start({ allowedHosts: ['parity.example'], publicOrigin: 'https://parity.example' })
  const headers = { Host: 'parity.example', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'other.example' }
  expect((await get('/api/snapshot', { headers: { ...headers, Origin: 'https://parity.example' } })).status).toBe(200)
  expect((await get('/api/snapshot', { headers: { ...headers, Origin: 'https://other.example' } })).status).toBe(403)
})

it('redacts a resolved secret in the HTML and JSON and returns plain errors', async () => {
  const token = 'FAKE_PARITY_SECRET_13c6c0'
  let fail = false
  const { get } = start({ snapshotSource: async () => {
    const secret = await resolveSecret('env:PARITY_TEST_TOKEN', { env: { PARITY_TEST_TOKEN: token } })
    if (fail) throw new Error('/project/private/config.ts: ' + secret)
    const changed = structuredClone(snapshot)
    changed.sites[0]!.environments[0]!.version.state = 'check'
    changed.sites[0]!.environments[0]!.version.reason = 'Fixture reported ' + secret
    return changed
  } })
  for (const path of ['/', '/api/snapshot']) {
    const response = await get(path)
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('Fixture reported')
    expect(body).not.toContain(token)
  }
  fail = true
  for (const path of ['/', '/api/snapshot']) {
    const response = await get(path)
    expect(response.status).toBe(500)
    checkHeaders(response.headers)
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(await response.text()).toBe('Internal Server Error')
  }
})

it('explicitly limits request lines and headers and secures parser errors', async () => {
  const { server } = start()
  expect((server as unknown as { maxHeaderSize: number }).maxHeaderSize).toBe(16 * 1024)
  expect(server.maxHeadersCount).toBe(2000)
  for (const [line, extra] of [['GET /' + 'a'.repeat(17_000) + ' HTTP/1.1', ''], ['GET / HTTP/1.1', 'X-Large: ' + 'a'.repeat(17_000) + '\r\n']]) {
    const response = await exchange(server, line + '\r\nHost: localhost:' + port + '\r\n' + extra + '\r\n')
    expect(response.status).toBe(431)
    checkHeaders(response.headers)
  }
})

it.each([
  ['10.20.31.255', ['10.20.16.0/20'], true],
  ['10.20.32.0', ['10.20.16.0/20'], false],
  ['2001:db8:abcd:1::10', ['2001:db8:abcd::/48'], true],
  ['2001:db8:abce::10', ['2001:db8:abcd::/48'], false],
  ['::ffff:192.0.2.7', ['192.0.2.0/24'], true],
  ['0:0:0:0:0:ffff:c000:207', ['192.0.2.0/24'], true],
  ['192.0.2.7', ['::ffff:192.0.2.0/120'], true],
  ['::ffff:192.0.3.7', ['192.0.2.0/24'], false],
  ['127.0.0.1', ['::/0'], false],
  ['127.0.0.1', [], false],
  [undefined, ['0.0.0.0/0'], false],
  ['invalid', ['::/0'], false],
  ['127.0.0.1', ['127.0.0.0/99', '127.0.0.0/', 'bad'], false],
] as const)('%s against %j => %s', (address, networks, trusted) => {
  expect(isTrusted(address, networks)).toBe(trusted)
})
