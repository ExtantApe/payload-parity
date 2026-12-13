import { once } from 'node:events'
import { METHODS, Server } from 'node:http'
import { Duplex } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { buildSnapshot, loadConfig, loadTenants, readSite, resolveSecret, withRedactedSecrets } from '@extantape/parity-core'
import { check, defineProvider } from '@extantape/parity-provider-kit'
import { buildTheme, themeCss } from '@extantape/parity-ui'
import { fixtureConfig, fixtureDir, fixtureNow } from '../../../fixtures/index.js'
import { createServer, isTrusted, type ServerOptions } from '../src/index.js'
import { renderPage } from '../src/page.js'

vi.mock('../src/page.js', { spy: true })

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
async function exchange(server: ReturnType<typeof createServer>, input: string, remoteAddress = '127.0.0.1') {
  let wire = ''
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      wire += chunk.toString()
      done()
    },
  })
  Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress })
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
  'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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

it('requires network hosting, an HTTPS public origin and an explicit allowlist outside loopback', async () => {
  const options = { config, snapshotSource: () => snapshot, host: '0.0.0.0' }
  expect(() => createServer({ ...options, allowedHosts: ['example.test'] })).toThrow(/network hosting/i)
  const enabled = await loadConfig({ ...fixtureConfig(), networkHosting: true })
  expect(() => createServer({ ...options, config: enabled, allowedHosts: [], publicOrigin: 'https://example.test' })).toThrow(/allowedHosts/)
  const network = { ...options, config: enabled, allowedHosts: ['example.test'] }
  expect(() => createServer({ ...options, config: enabled })).toThrow(/identity provider.*HTTPS/)
  expect(() => createServer(network)).toThrow(/identity provider.*HTTPS/)
  expect(() => createServer({ ...network, publicOrigin: 'http://example.test' })).toThrow(/identity provider.*HTTPS/)
  expect(createServer({ ...network, publicOrigin: 'https://example.test' }).listening).toBe(false)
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
  ['127.0.0.1', [], false],
  [undefined, ['127.0.0.0/8'], false],
  ['invalid', ['::1/128'], false],
] as const)('%s against %j => %s', (address, networks, trusted) => {
  expect(isTrusted(address, networks)).toBe(trusted)
})

it.each(['::1', '127.0.0.2', 'localhost'])('allows loopback binding to %s without network hosting', (host) => {
  expect(start({ host }).server.listening).toBe(false)
})

it.each(['127.0.0.0/33', '2001:db8::/129', 'invalid/24', '127.0.0.0/', 'bad', '0.0.0.0/0', '::/0'])(
  'rejects invalid trusted network %s at startup',
  (network) => expect(() => start({ trustedNetworks: ['127.0.0.0/8', network] })).toThrow(/trusted network/i),
)

it('keeps remote sessions read-only and rejects non-GET methods before routing', async () => {
  const snapshotSource = vi.fn(() => snapshot)
  const { server } = start({
    config: { ...config, networkHosting: true }, host: '0.0.0.0', publicOrigin: 'https://parity.example',
    allowedHosts: ['parity.example'], trustedNetworks: ['127.0.0.0/8'], snapshotSource,
  })
  const request = (method: string, path: string) => exchange(server,
    method + ' ' + path + ' HTTP/1.1\r\nHost: parity.example\r\nConnection: close\r\n\r\n', '192.0.2.7')
  const get = await request('GET', '/api/snapshot')
  expect(get.status).toBe(200)
  expect(get.headers.get('x-parity-mode')).toBe('read-only')
  snapshotSource.mockClear()
  for (const method of METHODS.filter((method) => method !== 'GET')) {
    const paths = method === 'CONNECT' ? ['parity.example:443'] : ['/', '/api/snapshot', '/healthz', '/missing']
    for (const path of paths) {
      const response = await request(method, path)
      expect(response.status, method + ' ' + path).toBe(405)
      expect(response.headers.get('allow')).toBe('GET')
      expect(response.headers.get('x-parity-mode')).toBe('read-only')
    }
  }
  expect(snapshotSource).not.toHaveBeenCalled()
})

function providerSnapshot(secret: string, quote = secret) {
  const host = defineProvider({
    name: 'secret-fixture',
    kind: 'host',
    settings: { parse: () => ({}) },
    can: {
      status: async (ctx) => check('Version reported ' + await ctx.secrets.resolve('env:FIXTURE_TOKEN'), { version: '1.2.3' }, fixtureNow),
      lastDeploy: async () => check('Deploy reported ' + quote, { at: fixtureNow.toISOString(), state: 'ready' }, fixtureNow),
    },
  }).load({}, { env: { FIXTURE_TOKEN: secret } })
  const original = config.sites[0]!
  const site = { ...original, environments: original.environments.map((env) => ({ ...env, host })) }
  const testConfig = { ...config, sites: [site] }
  return async () => buildSnapshot(testConfig, { [site.name]: await readSite(site, [], fixtureNow) }, fixtureNow)
}

const fakeUrl = 'https://private-fixture.test:8443/path'
const fakeToken = 'fixture+$token'
it.each([
  ['plain text', fakeToken, fakeToken],
  ['URL-encoded', fakeToken, encodeURIComponent(fakeToken)],
  ['base64', fakeToken, Buffer.from(fakeToken).toString('base64')],
  ['URL host', fakeUrl, new URL(fakeUrl).host],
])('scrubs %s across provider readings in JSON and HTML', async (_form, secret, quote) => {
  const { get } = start({ snapshotSource: providerSnapshot(secret, quote) })
  for (const path of ['/api/snapshot', '/']) {
    const response = await get(path)
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('Version reported [secret]')
    expect(body).toContain('Deploy reported [secret]')
    expect(body).not.toContain(secret)
    expect(body).not.toContain(quote)
  }
})

it('refuses a reading that resolved a short secret without altering other text', async () => {
  const { get } = start({ snapshotSource: providerSnapshot('epo', 'ordinary text') })
  const response = await get('/api/snapshot')
  const env = (await response.json()).sites[0].environments[0]
  expect(env.version.state).toBe('unknown')
  expect(env.version.value).toBeUndefined()
  expect(env.version.reason).toMatch(/^[^\r\n]*secret[^\r\n]*too short[^\r\n]*$/i)
  expect(env.lastDeploy.reason).toBe('Deploy reported ordinary text')
})

it('keeps overlapping refreshes in separate redaction scopes', async () => {
  const alpha = 'fixture-alpha-token'
  const beta = 'fixture-beta-token'
  const quotes = alpha + ' and ' + beta
  const [first, second] = await Promise.all([
    withRedactedSecrets(providerSnapshot(alpha, quotes)),
    withRedactedSecrets(providerSnapshot(beta, quotes)),
  ])
  expect(first.sites[0]?.environments[0]?.lastDeploy.reason).toBe('Deploy reported [secret] and ' + beta)
  expect(second.sites[0]?.environments[0]?.lastDeploy.reason).toBe('Deploy reported ' + alpha + ' and [secret]')
})

it('renders once per snapshot object', async () => {
  const render = vi.mocked(renderPage)
  render.mockClear()
  let latest = snapshot
  const { get } = start({ snapshotSource: () => latest })
  const first = await get('/')
  const second = await get('/')
  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  expect(await second.text()).toBe(await first.text())
  expect(render).toHaveBeenCalledTimes(1)
  latest = { ...snapshot }
  expect((await get('/')).status).toBe(200)
  expect(render).toHaveBeenCalledTimes(2)
  expect(render.mock.calls[1]?.[0]).toBe(latest)
})
