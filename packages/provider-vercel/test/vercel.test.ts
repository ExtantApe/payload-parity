import { describe, expect, it } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createVercelProvider, type FetchLike } from '../src/index.js'
import { HEALTH, HEALTH_BASE, PROJECT_ID, TEAM_ID, TOKEN, failingFetch, latestUrl, recordedFetch, redeployUrl, standardRoutes, type Recorded } from './recorded.js'

const settings = {
  projectId: 'env:EXAMPLE_PROJECT_ID',
  token: 'env:EXAMPLE_VERCEL_TOKEN',
  target: 'production',
}
const env = { EXAMPLE_PROJECT_ID: PROJECT_ID, EXAMPLE_VERCEL_TOKEN: TOKEN, EXAMPLE_TEAM_ID: TEAM_ID, EXAMPLE_HEALTH_URL: HEALTH_BASE }
const healthInput = { url: 'env:EXAMPLE_HEALTH_URL' }
const sources = { env }

let recorded: Recorded = recordedFetch(standardRoutes())
runProviderContract({
  makeProvider: (mode) => {
    if (mode === 'recorded') recorded = recordedFetch(standardRoutes())
    return createVercelProvider({ fetch: mode === 'recorded' ? recorded.fetch : failingFetch })
  },
  settings,
  invalidSettings: [
    {},
    { ...settings, projectId: PROJECT_ID },
    { ...settings, token: TOKEN },
    { ...settings, target: 'staging' },
    { ...settings, teamId: TEAM_ID },
  ],
  secrets: { env },
  inputs: { health: healthInput },
  writeCount: () => recorded.writes(),
})

const load = (fetch: FetchLike, raw: unknown = settings) => createVercelProvider({ fetch }).load(raw, sources)

describe('vercel provider', () => {
  it('is a host with status, health and a plan-first deploy', () => {
    const p = load(recordedFetch(standardRoutes()).fetch)
    expect(p.kind).toBe('host')
    expect(p.capabilities().sort()).toEqual(['deploy', 'health', 'lastDeploy', 'status'])
    expect(p.isWrite('deploy')).toBe(true)
    expect(p.isWrite('status')).toBe(false)
  })

  describe('status', () => {
    it('reads the version and commit in the shape core expects', async () => {
      const r = await load(recordedFetch(standardRoutes()).fetch).read('status')
      expect(r.state).toBe('ok')
      expect(r.value).toEqual({ version: '1.4.0', commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' })
    })

    it('is check, with unknown parts named, when the deployment records no version', async () => {
      const r = await load(recordedFetch(standardRoutes('deployments-no-version')).fetch).read('status')
      expect(r).toMatchObject({ state: 'check', reason: 'the deployment has no version recorded', value: { version: 'unknown' } })
    })

    it('reads the last deploy: when, how it ended and its id', async () => {
      const r = await load(recordedFetch(standardRoutes()).fetch).read('lastDeploy')
      expect(r.state).toBe('ok')
      expect(r.value).toEqual({ at: '2026-01-15T09:30:00.000Z', state: 'ready', id: 'dpl_madeUp001' })
      expect((await load(recordedFetch(standardRoutes('deployments-error')).fetch).read('lastDeploy')).state).toBe('failed')
      expect((await load(recordedFetch(standardRoutes('deployments-none')).fetch).read('lastDeploy')).state).toBe('unknown')
    })

    it('adds the team when one is set, and asks for the preview target when set', async () => {
      const rec = recordedFetch(standardRoutes())
      await load(rec.fetch, { ...settings, teamId: 'env:EXAMPLE_TEAM_ID' }).read('status')
      expect(rec.calls[0]?.url).toBe(latestUrl('production', true))
      const pre = recordedFetch({ [`GET ${latestUrl('preview')}`]: { body: standardRoutes()[`GET ${latestUrl()}`]?.body } })
      expect((await load(pre.fetch, { ...settings, target: 'preview' }).read('status')).state).toBe('ok')
    })

    it('maps each deployment state', async () => {
      const state = async (name: string) => load(recordedFetch(standardRoutes(name)).fetch).read('status')
      expect((await state('deployments-building')).state).toBe('check')
      const error = await state('deployments-error')
      expect(error).toMatchObject({ state: 'failed', reason: 'the latest deployment ended as error' })
      expect(error.value).toBeUndefined()
      const odd = await state('deployments-odd')
      expect(odd.state).toBe('unknown')
      expect(odd.reason).toContain('PAUSED')
    })

    it('is unknown when there is no deployment, never an empty ok', async () => {
      const r = await load(recordedFetch(standardRoutes('deployments-none')).fetch).read('status')
      expect(r).toMatchObject({ state: 'unknown', reason: 'Vercel has no production deployment for this project' })
    })

    const cases: [string, number, string][] = [
      ['a refused token', 401, 'refused the token (401)'],
      ['a forbidden call', 403, 'refused the token (403)'],
      ['a missing project', 404, '(404)'],
      ['a limit', 429, '(429)'],
      ['a server error', 500, 'answered 500'],
    ]
    for (const [name, status, text] of cases) {
      it(`gives unknown for ${name}`, async () => {
        const r = await load(recordedFetch({ [`GET ${latestUrl()}`]: { status } }).fetch).read('status')
        expect(r.state).toBe('unknown')
        expect(r.reason).toContain(text)
      })
    }

    it('gives unknown for an unreadable answer and for the wrong shape', async () => {
      const bad = await load(recordedFetch({ [`GET ${latestUrl()}`]: { unreadable: true } }).fetch).read('status')
      expect(bad.reason).toBe('Vercel gave an answer that could not be read')
      const shape = await load(recordedFetch({ [`GET ${latestUrl()}`]: { body: { deployments: [{ uid: 'x' }] } } }).fetch).read('status')
      expect(shape.reason).toBe('the Vercel answer did not have the expected shape')
    })

    it('gives unknown when a secret is missing, and makes no call', async () => {
      const rec = recordedFetch(standardRoutes())
      const r = await createVercelProvider({ fetch: rec.fetch }).load(settings, { env: {} }).read('status')
      expect(r.state).toBe('unknown')
      expect(r.reason).toContain('env:EXAMPLE_VERCEL_TOKEN')
      expect(rec.calls).toEqual([])
    })
  })

  describe('health', () => {
    const read = (fetch: FetchLike, input: unknown = healthInput, raw: unknown = settings) => load(fetch, raw).read('health', input)

    it('resolves the address from its secret reference and gives HealthInfo', async () => {
      const rec = recordedFetch(standardRoutes())
      const r = await read(rec.fetch)
      expect(r.state).toBe('ok')
      expect(r.value).toMatchObject({ up: true, statusCode: 200 })
      expect((r.value as { ms: number }).ms).toBeGreaterThanOrEqual(0)
      expect(rec.calls[0]?.url).toBe(HEALTH)
      expect(JSON.stringify(r)).not.toContain(HEALTH_BASE)
    })
    it('adds a path, and refuses one that is not plain', async () => {
      const rec = recordedFetch({ [`GET ${HEALTH_BASE}/api/health`]: { body: {} } })
      expect((await read(rec.fetch, { ...healthInput, path: '/api/health' })).state).toBe('ok')
      for (const path of ['api', '/a b', '/x/' + '.'.repeat(2) + '/y']) {
        const r = await read(recordedFetch(standardRoutes()).fetch, { ...healthInput, path })
        expect(r.state, path).toBe('unknown')
      }
    })
    it('accepts a plain address too', async () => {
      expect((await read(recordedFetch(standardRoutes()).fetch, { url: HEALTH })).state).toBe('ok')
    })
    it('is failed when the address answers with an error, with no value', async () => {
      const r = await read(recordedFetch({ [`GET ${HEALTH}`]: { status: 503 } }).fetch)
      expect(r).toMatchObject({ state: 'failed', reason: 'the health address answered 503' })
      expect(r.value).toBeUndefined()
    })
    it('is unknown when it does not answer, no address is given, the reference is missing or the address is odd', async () => {
      expect((await read(failingFetch)).reason).toBe('the health address did not answer')
      expect((await read(recordedFetch(standardRoutes()).fetch, {})).reason).toBe('no health address was given')
      const missing = await createVercelProvider({ fetch: recordedFetch(standardRoutes()).fetch }).load(settings, { env: {} }).read('health', healthInput)
      expect(missing.state).toBe('unknown')
      expect(missing.reason).toContain('env:EXAMPLE_HEALTH_URL')
      expect((await read(recordedFetch(standardRoutes()).fetch, { url: 'ftp://example.app' })).state).toBe('unknown')
    })
    it('sends no token to the address', async () => {
      const rec = recordedFetch(standardRoutes())
      await read(rec.fetch)
      expect(rec.calls[0]?.init.headers).toEqual({})
    })
  })

  describe('deploy', () => {
    it('plans without any call, naming references and never values', async () => {
      const rec = recordedFetch(standardRoutes())
      const plan = await load(rec.fetch).plan('deploy')
      expect(rec.calls).toEqual([])
      expect(plan.steps[0]).toContain('env:EXAMPLE_PROJECT_ID')
      expect(JSON.stringify(plan)).not.toContain(PROJECT_ID)
      expect(plan.reversible).toBe(false)
    })

    it('does nothing as a dry run, the default', async () => {
      const rec = recordedFetch(standardRoutes())
      const p = load(rec.fetch)
      const out = await p.apply('deploy', await p.plan('deploy'))
      expect(out.dryRun).toBe(true)
      expect(out.result).toBeUndefined()
      expect(rec.calls).toEqual([])
    })

    it('builds the latest deployment again only when dryRun is false', async () => {
      const rec = recordedFetch(standardRoutes())
      const p = load(rec.fetch)
      const out = await p.apply('deploy', await p.plan('deploy'), { dryRun: false })
      expect(out.result).toMatchObject({ state: 'ok', value: { id: 'dpl_madeUp002', url: 'https://example-site-def456.example.app', state: 'QUEUED' } })
      expect(rec.writes()).toBe(1)
      const post = rec.calls.find((c) => c.url === redeployUrl)
      expect(JSON.parse(post?.init.body ?? '{}')).toEqual({ name: 'example-site', deploymentId: 'dpl_madeUp001', target: 'production' })
      expect(post?.init.headers.authorization).toBe(`Bearer ${TOKEN}`)
    })

    it('fails without a write when there is nothing to build again', async () => {
      const rec = recordedFetch(standardRoutes('deployments-none'))
      const p = load(rec.fetch)
      const out = await p.apply('deploy', await p.plan('deploy'), { dryRun: false })
      expect(out.result?.state).toBe('failed')
      expect(rec.writes()).toBe(0)
    })

    it('reports a refused or unreachable write as not ok, and scrubs the token', async () => {
      const refused = recordedFetch({ ...standardRoutes(), [`POST ${redeployUrl}`]: { status: 403 } })
      const p = load(refused.fetch)
      expect((await p.apply('deploy', await p.plan('deploy'), { dryRun: false })).result?.state).toBe('failed')

      const leaky: FetchLike = async () => {
        throw new Error(`socket closed, header Bearer ${TOKEN}, project ${PROJECT_ID}`)
      }
      const q = load(leaky)
      const out = await q.apply('deploy', await q.plan('deploy'), { dryRun: false })
      expect(out.result?.state).toBe('unknown')
      expect(JSON.stringify(out)).not.toContain(TOKEN)
      expect(JSON.stringify(out)).not.toContain(PROJECT_ID)
    })
  })

  it('shows no secret value in any reading', async () => {
    const p = load(recordedFetch(standardRoutes()).fetch, { ...settings, teamId: 'env:EXAMPLE_TEAM_ID' })
    const text = JSON.stringify([await p.read('status'), await p.read('lastDeploy'), await p.read('health', healthInput), await p.plan('deploy')])
    for (const v of Object.values(env)) expect(text).not.toContain(v)
  })
})
