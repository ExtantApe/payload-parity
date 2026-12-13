import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createDigitalOceanProvider, type DigitalOceanOptions } from '../src/index.js'
import { failingFetch, fixture, publicLookup, recordedFetch } from './recorded.js'

const APP = 'a25fbc16-14e1-43ed-b86b-1fc833bcd4c5'
const TOKEN = 'madeUpDigitalOceanToken1234567890'
const appUrl = `https://api.digitalocean.com/v2/apps/${APP}`
const deployUrl = `${appUrl}/deployments`
const latest = `GET ${deployUrl}?per_page=1`
const app = `GET ${appUrl}`
const health = 'https://example-site.example.app/'
const settings = { appId: 'env:DEV_DO_APP', token: 'env:DEV_DO_TOKEN' }
const env = { DEV_DO_APP: APP, DEV_DO_TOKEN: TOKEN }
const load = (options: DigitalOceanOptions, overrides = {}) =>
  createDigitalOceanProvider({ lookup: publicLookup, ...options }).load(settings, { env: { ...env, ...overrides } })
const routes = () => ({
  [latest]: { body: fixture('deployments') },
  [app]: { body: fixture('app') },
  [`GET ${health}`]: { status: 200 },
  [`POST ${deployUrl}`]: { status: 201, body: fixture('redeploy-created') },
})
const withDeployment = (fields: Record<string, unknown>) => {
  const { deployments } = fixture('deployments') as { deployments: Record<string, unknown>[] }
  return { ...routes(), [latest]: { body: { deployments: [{ ...deployments[0], ...fields }] } } }
}

let recorded = recordedFetch(routes())
runProviderContract({
  makeProvider(mode) {
    if (mode === 'recorded') recorded = recordedFetch(routes())
    return createDigitalOceanProvider({ lookup: publicLookup, fetch: mode === 'recorded' ? recorded.fetch : failingFetch })
  },
  settings,
  invalidSettings: [{}, { ...settings, appId: APP }, { ...settings, token: TOKEN }],
  secrets: { env },
  writeCount: () => recorded.writes(),
})

describe('digitalocean provider', () => {
  it('offers the Vercel host capabilities and core value shapes', async () => {
    const rec = recordedFetch(routes())
    const p = load(rec)
    expect(p.kind).toBe('host')
    expect(p.capabilities().sort()).toEqual(['deploy', 'health', 'lastDeploy', 'status'])
    expect(await p.read('status', { branch: 'dev' })).toMatchObject({
      state: 'unknown', reason: 'This provider reads the whole app and takes no input.',
    })
    expect(rec.calls).toEqual([])
    expect((await p.read('lastDeploy')).value).toEqual({
      at: '2026-01-15T09:30:00.000Z', state: 'active', id: 'b77d7425-141e-42a9-b4f0-67aaef891d57',
    })
  })

  it.each([
    ['ACTIVE', 'ok'], ['PENDING_BUILD', 'check'], ['BUILDING', 'check'],
    ['PENDING_DEPLOY', 'check'], ['DEPLOYING', 'check'], ['ERROR', 'failed'],
    ['CANCELED', 'failed'], ['SUPERSEDED', 'unknown'], ['NEW_PHASE', 'unknown'],
  ])('maps %s to %s', async (phase, state) => {
    const p = load(recordedFetch(withDeployment({ phase })))
    for (const name of ['status', 'lastDeploy']) {
      const r = await p.read(name)
      expect(r.state).toBe(state)
      if (state === 'check') expect(r.reason).toBe('A deployment is in progress.')
      if (state === 'failed' || state === 'unknown') expect(r.value).toBeUndefined()
    }
  })

  it.each(['abcdef', 'ABCDEF0', 'abcdef0\n', 'a'.repeat(65)])('refuses invalid commit %j', async (source_commit_hash) => {
    const p = load(recordedFetch(withDeployment({ services: [{ source_commit_hash }] })))
    expect((await p.read('status')).state).toBe('unknown')
  })

  it.each([
    [401, 'DigitalOcean refused the token.'], [403, 'DigitalOcean refused the token.'],
    [404, 'DigitalOcean has no such app.'], [429, 'DigitalOcean asked us to slow down.'],
    [500, 'DigitalOcean answered 500.'], [302, 'DigitalOcean answered 302.'],
  ] as const)('maps HTTP %s without reading error bodies', async (status, reason) => {
    const r = await load(recordedFetch({ [latest]: { status, body: { message: `PRIVATE ${TOKEN} ${APP}` } } })).read('status')
    expect(r).toMatchObject({ state: 'unknown', reason })
  })

  it.each([{}, { deployments: [] }, { deployments: [null] }, { deployments: [{ phase: 'ACTIVE' }] }])(
    'gives unknown for malformed deployments %j', async (body) => {
      expect((await load(recordedFetch({ [latest]: { body } })).read('lastDeploy')).state).toBe('unknown')
    },
  )

  it('gives unknown for invalid dates and unreadable JSON', async () => {
    expect((await load(recordedFetch(withDeployment({ created_at: '2026-99-01T00:00:00Z' }))).read('lastDeploy')).state).toBe('unknown')
    expect((await load(recordedFetch({ [latest]: { unreadable: true } })).read('status')).state).toBe('unknown')
  })

  it.each([
    { DEV_DO_APP: APP + '/extra' }, { DEV_DO_APP: APP + '\n' },
    { DEV_DO_TOKEN: TOKEN + '\rsecret' }, { DEV_DO_TOKEN: TOKEN + '\nsecret' },
  ])('refuses invalid credentials before any request', async (overrides) => {
    const rec = recordedFetch(routes())
    const p = load(rec, overrides)
    expect((await p.read('status')).state).toBe('unknown')
    await expect(p.plan('deploy')).rejects.toThrow()
    expect(rec.calls).toEqual([])
  })

  it.each(['DigitalOcean', 'progress', 'summary', 'https', '29', 'state'])('refuses fixed-text collision %j', async (DEV_DO_TOKEN) => {
    const rec = recordedFetch(routes())
    const p = load(rec, { DEV_DO_TOKEN })
    const reason = 'The app id or token is too short to report safely.'
    const readReason = DEV_DO_TOKEN === '29' ? 'a resolved secret is too short to redact safely' : reason
    expect(await p.read('status')).toMatchObject({ state: 'unknown', reason: readReason })
    await expect(p.plan('deploy')).rejects.toThrow(reason)
    const plan = await load(recordedFetch(routes())).plan('deploy')
    expect((await p.apply('deploy', plan, { dryRun: false })).result).toMatchObject({ state: 'failed', reason })
    expect(rec.calls).toEqual([])
  })

  it('redacts a token that appears in the collision refusal itself', async () => {
    const rec = recordedFetch(routes())
    const p = load(rec, { DEV_DO_TOKEN: 'short' })
    const reason = 'The app id or token is too [secret] to report safely.'
    expect(await p.read('status')).toMatchObject({ state: 'unknown', reason })
    await expect(p.plan('deploy')).rejects.toThrow(reason)
    const plan = await load(recordedFetch(routes())).plan('deploy')
    expect((await p.apply('deploy', plan, { dryRun: false })).result).toMatchObject({ state: 'failed', reason })
    expect(rec.calls).toEqual([])
  })

  it('keeps secrets out of API data, fetch errors and plans', async () => {
    const token = 'bcd1234'
    const p = load(recordedFetch(withDeployment({ id: APP, services: [{ source_commit_hash: token }], cause: TOKEN })), { DEV_DO_TOKEN: token })
    const planError = await p.plan('deploy').catch((error: Error) => error.message)
    const output = JSON.stringify([await p.read('status'), await p.read('lastDeploy'), planError])
    for (const secret of [APP, TOKEN, token]) expect(output).not.toContain(secret)
    const r = await load({ fetch: async () => { throw new Error(`PRIVATE ${TOKEN} ${APP}`) } }).read('status')
    expect(r.state).toBe('unknown')
    expect(JSON.stringify(r)).not.toMatch(/PRIVATE|madeUpDigitalOceanToken|a25fbc16/)
  })

  it.each(['fetch', 'json'])('enforces the timeout when %s ignores the signal', async (stage) => {
    let signal: AbortSignal | undefined
    const r = await load({
      timeoutMs: 5,
      fetch: async (_url, init) => {
        signal = init.signal
        if (stage === 'fetch') return new Promise(() => {})
        return { ok: true, status: 200, json: async () => new Promise(() => {}) }
      },
    }).read('status')
    expect(r).toMatchObject({ state: 'unknown', reason: 'The DigitalOcean request timed out.' })
    expect(signal?.aborted).toBe(true)
  })

  it('checks the App Platform live URL without credentials and adds a health path', async () => {
    const url = health + 'api/health'
    const rec = recordedFetch({ ...routes(), [`GET ${url}`]: {} })
    const p = load(rec)
    expect(await p.read('health', { url: 'env:IGNORED', path: '/api/health' })).toMatchObject({
      state: 'unknown', reason: 'This provider reads the whole app and takes no input.',
    })
    expect(rec.calls).toEqual([])
    expect(await p.read('health', { path: '/api/health' })).toMatchObject({
      state: 'ok', value: { up: true, statusCode: 200, ms: expect.any(Number) },
    })
    expect(rec.calls[1]).toEqual({ url, init: { method: 'GET', headers: {}, redirect: 'manual', signal: expect.any(AbortSignal) } })
  })

  it.each([
    'http://example.com', 'ftp://example.com', 'not a URL', 'https://u:p@example.com', 'https://localhost.',
    'https://a.localhost', 'https://0x7f.1', 'https://169.254.169.254', 'https://10.0.0.1',
    'https://172.16.0.1', 'https://192.168.0.1', 'https://100.64.0.1', 'https://198.18.0.1',
    'https://192.0.0.1', 'https://224.0.0.1', 'https://255.255.255.255', 'https://[::1]',
    'https://[::ffff:127.0.0.1]', 'https://[::ffff:0:7f00:1]', 'https://[64:ff9b::7f00:1]',
    'https://[64:ff9b:1::1]', 'https://[2001::1]', 'https://[2002::1]', 'https://[fe80::1]',
    'https://[fec0::1]', 'https://[fd00::1]', 'https://[ff02::1]',
  ])('refuses health address %s', async (live_url) => {
    const rec = recordedFetch({ [app]: { body: { app: { live_url } } } })
    expect((await load(rec).read('health')).state).toBe('unknown')
    expect(rec.calls.map(({ url }) => url)).toEqual([appUrl])
  })

  it.each(['api', '/a b', '/x/../y', '/x/%2e/y', '/x/%2F/y', '/x/%252e/y', '/x/%zz', '/a#b'])(
    'refuses unsafe health path %s', async (path) => {
      const rec = recordedFetch(routes())
      expect((await load(rec).read('health', { path })).state).toBe('unknown')
      expect(rec.calls).toEqual([])
    },
  )

  it.each([
    { answers: [] }, { answers: ['localhost'] }, { answers: ['203.0.113.10', '127.0.0.1'] }, { answers: ['ff02::1'] },
  ])('refuses DNS answers $answers', async ({ answers }) => {
    const rec = recordedFetch(routes())
    const lookup = async () => answers.map((address) => ({ address }))
    expect((await load({ ...rec, lookup }).read('health')).state).toBe('unknown')
    expect(rec.calls.map(({ url }) => url)).toEqual([appUrl])
  })

  it.each([302, 503])('reports health HTTP %s without following redirects', async (status) => {
    const rec = recordedFetch({ ...routes(), [`GET ${health}`]: { status } })
    expect(await load(rec).read('health')).toMatchObject({ state: 'failed', reason: expect.stringContaining(String(status)) })
    expect(rec.calls).toHaveLength(2)
    expect(rec.calls[1]?.init.redirect).toBe('manual')
  })

  it.each([
    ['DEPLOYING', 'A deployment is in progress.'],
    ['ERROR', 'The latest deployment failed; the previous one is still live.'],
  ])('shows the live deployment when latest is %s', async (phase, reason) => {
    const rec = recordedFetch({ ...withDeployment({ phase }), [app]: { body: fixture('app-active') } })
    expect(await load(rec).read('status')).toMatchObject({
      state: 'check', reason, value: { commit: '1234567a', at: '2026-01-14T09:30:00.000Z' },
    })
  })

  it.each(['services', 'static_sites', 'workers'])('finds the first commit in %s', async (component) => {
    const rec = recordedFetch(withDeployment({
      services: [{}], [component]: [{}, { source_commit_hash: 'abcdef0' }],
    }))
    expect(await load(rec).read('status')).toMatchObject({
      state: 'ok', value: { commit: 'abcdef0', at: '2026-01-15T09:30:00.000Z' },
    })
  })

  it('rejects a health path over 2048 characters before any lookup or request', async () => {
    const rec = recordedFetch(routes())
    const lookup = vi.fn(publicLookup)
    expect((await load({ ...rec, lookup }).read('health', { path: '/' + 'a'.repeat(2048) })).state).toBe('unknown')
    expect(rec.calls).toEqual([])
    expect(lookup).not.toHaveBeenCalled()
  })

  it.each(['lookup', 'fetch'])('bounds a hanging health %s and handles a late rejection', async (stage) => {
    const rec = recordedFetch(routes())
    let rejectLate!: (error: Error) => void
    const hanging = new Promise<never>((_, reject) => { rejectLate = reject })
    const lookup = vi.fn(stage === 'lookup' ? () => hanging : publicLookup)
    const healthFetch = vi.fn(() => hanging)
    const p = load({
      lookup, timeoutMs: 20,
      fetch: (url, init) => url === health ? healthFetch() : rec.fetch(url, init),
    })
    expect(await p.read('health')).toMatchObject({ state: 'unknown', reason: 'The health check timed out.' })
    expect(lookup).toHaveBeenCalledOnce()
    expect(healthFetch).toHaveBeenCalledTimes(stage === 'fetch' ? 1 : 0)
    rejectLate(new Error('late failure'))
    await setImmediate()
  })

  it('pins the reviewed deployment, dry-runs offline, and sends exactly one force build', async () => {
    const rec = recordedFetch(routes())
    const p = load(rec)
    const plan = await p.plan('deploy')
    const pin = {
      deploymentId: 'b77d7425-141e-42a9-b4f0-67aaef891d57', commit: 'a1b2c3d4', phase: 'ACTIVE',
    }
    expect(plan).toMatchObject({ ...pin, appFingerprint: expect.stringMatching(/^[0-9a-f]{12}$/) })
    for (const value of [...Object.values(pin), Reflect.get(plan, 'appFingerprint')]) {
      expect(plan.steps.join(' ')).toContain(value)
    }
    expect(JSON.stringify(plan)).not.toContain(APP)
    const gets = [[appUrl, 'GET', 'error'], [deployUrl + '?per_page=1', 'GET', 'error']]
    const calls = () => rec.calls.map(({ url, init }) => [url, init.method, init.redirect])
    expect(calls()).toEqual(gets)
    expect(await p.apply('deploy', plan)).toEqual({ dryRun: true, plan })
    expect(calls()).toEqual(gets)
    expect((await p.apply('deploy', plan, { dryRun: false })).result?.state).toBe('ok')
    expect(calls()).toEqual([...gets, ...gets, [deployUrl, 'POST', 'error']])
    expect(rec.calls[4]?.init).toMatchObject({
      headers: { Authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: '{"force_build":true}',
    })
  })

  it.each<[string, string]>([
    ['hand-written', 'The deploy plan could not be verified.'],
    ['edited', 'The deploy plan could not be verified.'],
    ['foreign app', 'The app has changed since planning.'],
    ['stale', 'The latest deployment has changed since planning.'],
    ...['PENDING_BUILD', 'BUILDING', 'PENDING_DEPLOY', 'DEPLOYING'].map<[string, string]>(
      (phase) => [phase, 'The latest deployment is still in progress.'],
    ),
  ])('refuses %s without a POST', async (scenario, reason) => {
    const answers = routes()
    const rec = recordedFetch(answers)
    const provider = createDigitalOceanProvider(rec)
    const currentEnv = { ...env }
    const p = provider.load(settings, { env: currentEnv })
    const plan = await p.plan('deploy')
    if (scenario === 'hand-written') {
      Reflect.deleteProperty(plan, 'proof')
    } else if (scenario === 'edited') {
      plan.summary = 'Edited'
    } else if (scenario === 'foreign app') {
      currentEnv.DEV_DO_APP = 'a25fbc16-14e1-43ed-b86b-1fc833bcd4c6'
      Object.assign(answers, {
        [app.replace(APP, currentEnv.DEV_DO_APP)]: answers[app],
        [latest.replace(APP, currentEnv.DEV_DO_APP)]: answers[latest],
      })
    } else if (scenario === 'stale') {
      Object.assign(answers, withDeployment({ id: 'b77d7425-141e-42a9-b4f0-67aaef891d58' }))
    } else {
      Object.assign(answers, withDeployment({ phase: scenario }))
    }
    expect((await p.apply('deploy', plan, { dryRun: false })).result).toMatchObject({ state: 'failed', reason })
    expect(rec.writes()).toBe(0)
  })

  it.each(['\0', '\u2028'])('refuses a token with invalid character %j before fetching', async (character) => {
    const rec = recordedFetch(routes())
    const plan = await load(rec).plan('deploy')
    const invalid = load(rec, { DEV_DO_TOKEN: TOKEN + character })
    rec.calls.length = 0
    expect((await invalid.apply('deploy', plan, { dryRun: false })).result).toMatchObject({
      state: 'failed', reason: 'The DigitalOcean answer could not be read.',
    })
    expect(rec.calls).toEqual([])
  })

  it.each(['response', 'rejection', 'sync throw', 'timeout'])('reports a POST as sent only after fetch settles (%s)', async (outcome) => {
    const rec = recordedFetch({ ...routes(), ['POST ' + deployUrl]: { unreadable: true } })
    let rejectLate: (error: Error) => void = () => {}
    const p = load({
      timeoutMs: 20,
      fetch: (url, init) => {
        if (init.method === 'GET' || outcome === 'response') return rec.fetch(url, init)
        if (outcome === 'sync throw') throw new Error('Request could not be constructed')
        if (outcome === 'rejection') return Promise.reject(new Error('Network failure'))
        return new Promise((_, reject) => { rejectLate = reject })
      },
    })
    const plan = await p.plan('deploy')
    const { result } = await p.apply('deploy', plan, { dryRun: false })
    if (outcome === 'timeout') {
      expect(result?.reason).toBe('The DigitalOcean request timed out.')
      rejectLate(new Error('late network failure'))
      await setImmediate()
    } else if (outcome === 'sync throw') {
      expect(result).toMatchObject({ state: 'failed', reason: 'DigitalOcean could not be reached.' })
    } else {
      expect(result).toMatchObject({
        state: 'unknown', reason: expect.stringContaining('The deploy request was sent'),
      })
    }
  })
})
