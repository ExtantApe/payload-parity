import { describe, expect, it } from 'vitest'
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
  return { [latest]: { body: { deployments: [{ ...deployments[0], ...fields }] } } }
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
    const p = load(recordedFetch(routes()))
    expect(p.kind).toBe('host')
    expect(p.capabilities().sort()).toEqual(['deploy', 'health', 'lastDeploy', 'status'])
    expect((await p.read('status', { branch: 'dev' })).value).toEqual({ commit: 'a1b2c3d4' })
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

  it.each(['DigitalOcean', 'in progress', 'summary', 'https', '29', 'state'])('refuses fixed-text collision %j', async (DEV_DO_TOKEN) => {
    const rec = recordedFetch(routes())
    const p = load(rec, { DEV_DO_TOKEN })
    const reason = 'The app id or token is too short to report safely.'
    expect(await p.read('status')).toMatchObject({ state: 'unknown', reason })
    await expect(p.plan('deploy')).rejects.toThrow(reason)
    const plan = await load(rec).plan('deploy')
    expect((await p.apply('deploy', plan, { dryRun: false })).result).toMatchObject({ state: 'failed', reason })
    expect(rec.calls).toEqual([])
  })

  it('redacts a token that appears in the collision refusal itself', async () => {
    const rec = recordedFetch(routes())
    const p = load(rec, { DEV_DO_TOKEN: 'too short' })
    const reason = 'The app id or token is [secret] to report safely.'
    expect(await p.read('status')).toMatchObject({ state: 'unknown', reason })
    await expect(p.plan('deploy')).rejects.toThrow(reason)
    const plan = await load(rec).plan('deploy')
    expect((await p.apply('deploy', plan, { dryRun: false })).result).toMatchObject({ state: 'failed', reason })
    expect(rec.calls).toEqual([])
  })

  it('keeps secrets out of API data, fetch errors and plans', async () => {
    const token = 'bcd1234'
    const p = load(recordedFetch(withDeployment({ id: APP, services: [{ source_commit_hash: token }], cause: TOKEN })), { DEV_DO_TOKEN: token })
    const output = JSON.stringify([await p.read('status'), await p.read('lastDeploy'), await p.plan('deploy')])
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
    expect(await load(rec).read('health', { url: 'env:IGNORED', path: '/api/health' })).toMatchObject({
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

  it('plans and dry-runs offline, then sends exactly one force build', async () => {
    const rec = recordedFetch(routes())
    const p = load(rec)
    const plan = await p.plan('deploy')
    expect(plan.summary).toBe('Redeploy the latest source of app named by env:DEV_DO_APP.')
    expect(await p.apply('deploy', plan)).toEqual({ dryRun: true, plan })
    expect(rec.calls).toEqual([])
    expect((await p.apply('deploy', plan, { dryRun: false })).result?.state).toBe('ok')
    expect(rec.calls).toEqual([{
      url: deployUrl,
      init: {
        method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: '{"force_build":true}', redirect: 'error', signal: expect.any(AbortSignal),
      },
    }])
  })

  it('refuses edited plans and reports uncertainty after an unreadable POST response', async () => {
    const rec = recordedFetch({ [`POST ${deployUrl}`]: { unreadable: true } })
    const p = load(rec)
    const plan = await p.plan('deploy')
    expect((await p.apply('deploy', { ...plan, summary: 'Edited' }, { dryRun: false })).result?.state).toBe('failed')
    expect(rec.calls).toEqual([])
    expect((await p.apply('deploy', plan, { dryRun: false })).result).toMatchObject({
      state: 'unknown', reason: expect.stringContaining('check DigitalOcean before trying again'),
    })
  })
})
