import { describe, expect, it } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createVercelProvider, type FetchLike } from '../src/index.js'
import { HEALTH, HEALTH_BASE, PROJECT_ID, TEAM_ID, TOKEN, failingFetch, fixture, latestUrl, publicLookup, recordedFetch, redeployUrl, standardRoutes, type Recorded } from './recorded.js'

const settings = {
  projectId: 'env:EXAMPLE_PROJECT_ID',
  token: 'env:EXAMPLE_VERCEL_TOKEN',
  target: 'production',
}
const env = { EXAMPLE_PROJECT_ID: PROJECT_ID, EXAMPLE_VERCEL_TOKEN: TOKEN, EXAMPLE_TEAM_ID: TEAM_ID, EXAMPLE_HEALTH_URL: HEALTH_BASE }
const healthInput = { url: 'env:EXAMPLE_HEALTH_URL' }
const sources = { env }
const deployInput = { branch: 'main' }
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const readyUrl = latestUrl('production', false, { ready: true })
const branchUrl = latestUrl('production', false, { branch: 'main' })

let recorded: Recorded = recordedFetch(standardRoutes())
runProviderContract({
  makeProvider: (mode) => {
    if (mode === 'recorded') recorded = recordedFetch(standardRoutes())
    return createVercelProvider({ lookup: publicLookup, fetch: mode === 'recorded' ? recorded.fetch : failingFetch })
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
  inputs: { health: healthInput, deploy: deployInput },
  writeCount: () => recorded.writes(),
})

type Deployment = { created: number; meta: Record<string, string> } & Record<string, unknown>
const ready = (): Deployment => (fixture('deployments-ready') as { deployments: [Deployment] }).deployments[0]

const load = (fetch: FetchLike, raw: unknown = settings) => createVercelProvider({ lookup: publicLookup, fetch }).load(raw, sources)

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

    it('is check, and leaves the version out, when the deployment records no version', async () => {
      const r = await load(recordedFetch(standardRoutes('deployments-no-version')).fetch).read('status')
      expect(r).toMatchObject({ state: 'check', reason: 'the deployment has no version recorded' })
      expect(r.value).toEqual({ commit: COMMIT })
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
      expect(rec.calls[0]?.url).toBe(latestUrl('production', true, { ready: true }))
      // Vercel gives a preview deployment a null target.
      const body = { deployments: [{ ...ready(), target: null }] }
      const pre = recordedFetch({ [`GET ${latestUrl('preview', false, { ready: true })}`]: { body } })
      expect((await load(pre.fetch, { ...settings, target: 'preview' }).read('status')).state).toBe('ok')
    })

    it('reads the latest ready deployment, even when a newer build failed', async () => {
      const newer = { ...ready(), uid: 'dpl_madeUp009', state: 'ERROR', created: ready().created + 60_000 }
      const rec = recordedFetch({ [`GET ${readyUrl}`]: { body: { deployments: [newer, ready()] } } })
      expect(await load(rec.fetch).read('status')).toMatchObject({ state: 'ok', value: { commit: COMMIT } })
    })

    it('asks for the branch, and drops an answer from another branch or target', async () => {
      const url = latestUrl('production', false, { branch: 'dev', ready: true })
      const other = [ready(), { ...ready(), target: null, meta: { ...ready().meta, githubCommitRef: 'dev' } }]
      const rec = recordedFetch({ [`GET ${url}`]: { body: { deployments: other } } })
      const r = await load(rec.fetch).read('status', { branch: 'dev' })
      expect(rec.calls[0]?.url).toBe(url)
      expect(r).toMatchObject({ state: 'unknown', reason: 'Vercel has no ready production deployment for this project on dev' })
      const last = recordedFetch({ [`GET ${latestUrl('production', false, { branch: 'dev' })}`]: { body: { deployments: other } } })
      expect((await load(last.fetch).read('lastDeploy', { branch: 'dev' })).state).toBe('unknown')
    })

    it('maps each deployment state', async () => {
      const state = async (name: string) => load(recordedFetch(standardRoutes(name)).fetch).read('lastDeploy')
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
      expect(r).toMatchObject({ state: 'unknown', reason: 'Vercel has no ready production deployment for this project' })
    })

    it('gives up on a request that takes too long, and refuses redirects', async () => {
      let redirect: string | undefined
      const slow: FetchLike = (_url, init) => {
        redirect = init.redirect
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('timed out'))))
      }
      const r = await createVercelProvider({ lookup: publicLookup, fetch: slow, timeoutMs: 5 }).load(settings, sources).read('status')
      expect(r).toMatchObject({ state: 'unknown', reason: 'Vercel could not be reached (timed out)' })
      expect(redirect).toBe('error')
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
        const r = await load(recordedFetch({ [`GET ${readyUrl}`]: { status } }).fetch).read('status')
        expect(r.state).toBe('unknown')
        expect(r.reason).toContain(text)
      })
    }

    it('gives unknown for an unreadable answer and for the wrong shape', async () => {
      const bad = await load(recordedFetch({ [`GET ${readyUrl}`]: { unreadable: true } }).fetch).read('status')
      expect(bad.reason).toBe('Vercel gave an answer that could not be read')
      const shape = await load(recordedFetch({ [`GET ${readyUrl}`]: { body: { deployments: [{ uid: 'x' }] } } }).fetch).read('status')
      expect(shape.reason).toBe('the Vercel answer did not have the expected shape')
    })

    it('gives unknown when a secret is missing, and makes no call', async () => {
      const rec = recordedFetch(standardRoutes())
      const r = await createVercelProvider({ lookup: publicLookup, fetch: rec.fetch }).load(settings, { env: {} }).read('status')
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
      const up = '.'.repeat(2)
      const paths = ['api', '/a b', `/x/${up}/y`, '/x/%2e%2e/y', '/x/%2E./y', '/x/%2e/y', '/x%2f%2e%2e%2fy', '/x/%252e%252e/y', '/x\\y', '/x/%zz', '/a#b']
      for (const path of paths) {
        const other = recordedFetch(standardRoutes())
        expect((await read(other.fetch, { ...healthInput, path })).state, path).toBe('unknown')
        expect(other.calls, path).toEqual([])
      }
    })
    it('takes a secret reference only, never a plain address', async () => {
      const rec = recordedFetch(standardRoutes())
      const r = await read(rec.fetch, { url: HEALTH_BASE })
      expect(r).toMatchObject({ state: 'unknown', reason: 'the health address must be a secret reference such as env:EXAMPLE_SITE_URL' })
      expect(rec.calls).toEqual([])
    })
    it('refuses user names, other schemes and addresses that point back at this machine', async () => {
      const refused = [
        'https://user:pass@example.com', 'https://user@example.com','ftp://example.app', 'not an address',
        'http://localhost', 'http://localhost.', 'http://api.localhost:3000', 'http://127.0.0.1', 'http://127.9.9.9', 'http://2130706433', 'http://0x7f.1', 'http://0.0.0.0',
        'http://169.254.169.254', 'http://[::1]', 'http://[::]', 'http://[0:0:0:0:0:0:0:1]', 'http://[fe80::1]', 'http://[febf::1]', 'http://[fec0::1]', 'http://[feff::1]',
        'http://[::ffff:127.0.0.1]', 'http://[::ffff:169.254.169.254]', 'http://[::ffff:7f00:1]', 'http://[::127.0.0.1]', 'http://[64:ff9b::7f00:1]',
      ]
      for (const address of refused) {
        const rec = recordedFetch(standardRoutes())
        const p = createVercelProvider({ lookup: publicLookup, fetch: rec.fetch }).load(settings, { env: { EXAMPLE_HEALTH_URL: address } })
        const r = await p.read('health', healthInput)
        expect(r.state, address).toBe('unknown')
        expect(rec.calls, address).toEqual([])
        expect(JSON.stringify(r), address).not.toContain(address)
      }
    })
    it('refuses private network addresses', async () => {
      const refused = [
        'http://10.0.0.5', 'http://10.255.255.255', 'http://172.16.0.1', 'http://172.31.255.254', 'http://192.168.1.10', 'http://100.64.0.1', 'http://100.127.255.254',
        'http://[fc00::1]', 'http://[fd12:3456:789a::1]', 'http://[::ffff:10.0.0.5]', 'http://[::ffff:192.168.1.10]',
      ]
      for (const address of refused) {
        const rec = recordedFetch(standardRoutes())
        const r = await createVercelProvider({ lookup: publicLookup, fetch: rec.fetch }).load(settings, { env: { EXAMPLE_HEALTH_URL: address } }).read('health', healthInput)
        expect(r.state, address).toBe('unknown')
        expect(rec.calls, address).toEqual([])
      }
      // The neighbors of those ranges are public and still checked.
      for (const address of ['http://172.32.0.1', 'http://100.128.0.1', 'http://11.0.0.1']) {
        const rec = recordedFetch({ [`GET ${address}/`]: { body: 'ok' } })
        const r = await createVercelProvider({ lookup: publicLookup, fetch: rec.fetch }).load(settings, { env: { EXAMPLE_HEALTH_URL: address } }).read('health', healthInput)
        expect(r.state, address).toBe('ok')
      }
    })
    it('refuses wrapped, multicast and special-use addresses, and still reads public neighbors', async () => {
      const refused = [
        'http://[2002:7f00:1::]', 'http://[2002:c0a8:101::1]', 'http://[2002::1]',
        'http://[::ffff:0:7f00:1]', 'http://[::ffff:0:a00:5]',
        'http://[64:ff9b:1::1]', 'http://[64:ff9b:1:ffff::1]',
        'http://[2001:0::1]', 'http://[2001::4136:e378:8000:63bf]',
        'http://224.0.0.1', 'http://239.255.255.250', 'http://[ff02::1]', 'http://[ff0e::1]',
        'http://255.255.255.255', 'http://240.0.0.1', 'http://250.1.2.3',
        'http://198.18.0.1', 'http://198.19.255.254', 'http://192.0.0.1', 'http://192.0.0.170',
      ]
      for (const address of refused) {
        const rec = recordedFetch(standardRoutes())
        const r = await createVercelProvider({ lookup: publicLookup, fetch: rec.fetch }).load(settings, { env: { EXAMPLE_HEALTH_URL: address } }).read('health', healthInput)
        expect(r.state, address).toBe('unknown')
        expect(rec.calls, address).toEqual([])
      }
      // A host name that resolves to one of them is refused too.
      for (const resolved of ['2002:7f00:1::', '::ffff:0:7f00:1', '64:ff9b:1::5', '2001::1', '224.0.0.5', 'ff02::5', '255.255.255.255', '240.1.1.1', '198.18.5.5', '192.0.0.9']) {
        const rec = recordedFetch(standardRoutes())
        const lookup = async () => [{ address: resolved }]
        const r = await createVercelProvider({ lookup, fetch: rec.fetch }).load(settings, sources).read('health', healthInput)
        expect(r.state, resolved).toBe('unknown')
        expect(rec.calls, resolved).toEqual([])
      }
      // Public neighbors still pass.
      for (const address of ['http://198.20.0.1', 'http://192.0.1.1', 'http://223.255.255.254', 'http://[2001:4860:4860::8888]', 'http://[2003::1]', 'http://[2606:4700::1111]']) {
        const rec = recordedFetch({ [`GET ${address}/`]: { body: 'ok' } })
        const r = await createVercelProvider({ lookup: publicLookup, fetch: rec.fetch }).load(settings, { env: { EXAMPLE_HEALTH_URL: address } }).read('health', healthInput)
        expect(r.state, address).toBe('ok')
      }
    })
    it('looks a host name up first, and refuses one that resolves to this machine, its local link or a private network', async () => {
      const answers: Record<string, string[]> = {
        loopback: ['127.0.0.1'],
        loopback6: ['::1'],
        mapped: ['::ffff:127.0.0.1'],
        linkLocal: ['169.254.169.254'],
        private10: ['10.1.2.3'],
        private172: ['172.20.0.9'],
        private192: ['192.168.0.7'],
        shared: ['100.64.1.1'],
        uniqueLocal: ['fd00::7'],
        mixed: ['203.0.113.10', '127.0.0.1'],
        notAnAddress: ['localhost'],
      }
      for (const [name, addresses] of Object.entries(answers)) {
        const rec = recordedFetch(standardRoutes())
        const asked: string[] = []
        const lookup = async (hostname: string) => {
          asked.push(hostname)
          return addresses.map((address) => ({ address }))
        }
        const r = await createVercelProvider({ lookup, fetch: rec.fetch }).load(settings, sources).read('health', healthInput)
        expect(r, name).toMatchObject({ state: 'unknown', reason: 'the health address points at this machine, its local link or a private network, which is not checked' })
        expect(asked, name).toEqual(['example-site.example.app'])
        expect(rec.calls, name).toEqual([])
      }
    })
    it('sends nothing when the host name cannot be looked up, and looks up no literal address', async () => {
      const failing = [
        async () => {
          throw new Error('getaddrinfo ENOTFOUND')
        },
        async () => [],
      ]
      for (const lookup of failing) {
        const rec = recordedFetch(standardRoutes())
        const r = await createVercelProvider({ lookup, fetch: rec.fetch }).load(settings, sources).read('health', healthInput)
        expect(r).toMatchObject({ state: 'unknown', reason: 'the health address could not be looked up' })
        expect(rec.calls).toEqual([])
      }
      let asked = 0
      const counting = async () => {
        asked += 1
        return [{ address: '203.0.113.10' }]
      }
      const address = 'http://203.0.113.20'
      const rec = recordedFetch({ [`GET ${address}/`]: { body: 'ok' } })
      const r = await createVercelProvider({ lookup: counting, fetch: rec.fetch }).load(settings, { env: { EXAMPLE_HEALTH_URL: address } }).read('health', healthInput)
      expect(r.state).toBe('ok')
      expect(asked).toBe(0)
    })
    it('does not follow a redirect', async () => {
      const rec = recordedFetch({ [`GET ${HEALTH}`]: { status: 302 } })
      const r = await read(rec.fetch)
      expect(r).toMatchObject({ state: 'failed', reason: 'the health address answered 302, a redirect, which is not followed' })
      expect(rec.calls.map((c) => c.init.redirect)).toEqual(['manual'])
      expect(rec.calls[0]?.init.signal).toBeInstanceOf(AbortSignal)
    })
    it('is failed when the address answers with an error, with no value', async () => {
      const r = await read(recordedFetch({ [`GET ${HEALTH}`]: { status: 503 } }).fetch)
      expect(r).toMatchObject({ state: 'failed', reason: 'the health address answered 503' })
      expect(r.value).toBeUndefined()
    })
    it('is unknown when it does not answer, no address is given, the reference is missing or the address is odd', async () => {
      expect((await read(failingFetch)).reason).toBe('the health address did not answer')
      expect((await read(recordedFetch(standardRoutes()).fetch, {})).reason).toBe('no health address was given')
      const missing = await createVercelProvider({ lookup: publicLookup, fetch: recordedFetch(standardRoutes()).fetch }).load(settings, { env: {} }).read('health', healthInput)
      expect(missing.state).toBe('unknown')
      expect(missing.reason).toContain('env:EXAMPLE_HEALTH_URL')
    })
    it('sends no token to the address', async () => {
      const rec = recordedFetch(standardRoutes())
      await read(rec.fetch)
      expect(rec.calls[0]?.init.headers).toEqual({})
    })
  })

  describe('deploy', () => {
    const planned = async (routes = standardRoutes()) => {
      const rec = recordedFetch(routes)
      const p = load(rec.fetch)
      return { rec, p, plan: await p.plan('deploy', deployInput) }
    }
    // Plans against one answer and applies against another, as time passing would.
    const applyAfter = async (later: Record<string, unknown>[]) => {
      const { plan } = await planned()
      const rec = recordedFetch({ ...standardRoutes(), [`GET ${branchUrl}`]: { body: { deployments: later } } })
      const out = await load(rec.fetch).apply('deploy', plan, { dryRun: false })
      return { out, rec }
    }

    it('plans with reads only, pinned to the deployment, commit and branch, naming references and never values', async () => {
      const { rec, plan } = await planned()
      expect(rec.writes()).toBe(0)
      expect(plan).toMatchObject({ deploymentId: 'dpl_madeUp001', commit: COMMIT, branch: 'main', reversible: false })
      expect(plan.summary).toBe('Build commit a1b2c3d from main again on Vercel, for production.')
      expect(plan.steps[0]).toContain('dpl_madeUp001')
      expect(plan.steps[0]).toContain('env:EXAMPLE_PROJECT_ID')
      expect(JSON.stringify(plan)).not.toContain(PROJECT_ID)
    })

    it('needs a branch, and will not plan a build that is not ready or has no commit', async () => {
      await expect(load(recordedFetch(standardRoutes()).fetch).plan('deploy')).rejects.toThrow(/branch to deploy is required/)
      for (const name of ['deployments-error', 'deployments-building']) await expect(planned(standardRoutes(name))).rejects.toThrow(/not ready/)
      await expect(planned(standardRoutes('deployments-none'))).rejects.toThrow(/no production deployment/)
      const bare = { [`GET ${branchUrl}`]: { body: { deployments: [{ ...ready(), meta: { githubCommitRef: 'main' } }] } } }
      await expect(planned(bare)).rejects.toThrow(/records no commit/)
    })

    it('does nothing as a dry run, the default', async () => {
      const { rec, p, plan } = await planned()
      const before = rec.calls.length
      const out = await p.apply('deploy', plan)
      expect(out.dryRun).toBe(true)
      expect(out.result).toBeUndefined()
      expect(rec.calls).toHaveLength(before)
    })

    it('builds the pinned deployment again only when dryRun is false', async () => {
      const { rec, p, plan } = await planned()
      const out = await p.apply('deploy', plan, { dryRun: false })
      expect(out.result).toMatchObject({ state: 'ok', value: { id: 'dpl_madeUp002', url: 'https://example-site-def456.example.app', state: 'QUEUED' } })
      expect(rec.writes()).toBe(1)
      const post = rec.calls.find((c) => c.url === redeployUrl)
      expect(JSON.parse(post?.init.body ?? '{}')).toEqual({ name: 'example-site', deploymentId: 'dpl_madeUp001', target: 'production' })
      expect(post?.init.headers.authorization).toBe(`Bearer ${TOKEN}`)
      expect(post?.init.redirect).toBe('error')
    })

    it('leaves target out for a preview build, which is how Vercel asks for one', async () => {
      const body = { deployments: [{ ...ready(), target: null }] }
      const rec = recordedFetch({ ...standardRoutes(), [`GET ${latestUrl('preview', false, { branch: 'main' })}`]: { body } })
      const p = load(rec.fetch, { ...settings, target: 'preview' })
      const out = await p.apply('deploy', await p.plan('deploy', deployInput), { dryRun: false })
      expect(out.result?.state).toBe('ok')
      const post = rec.calls.find((c) => c.url === redeployUrl)
      expect(JSON.parse(post?.init.body ?? '{}')).toEqual({ name: 'example-site', deploymentId: 'dpl_madeUp001' })
    })

    it('reads a deployment with no target at all as a preview: built again for preview, never for production', async () => {
      const bare: Record<string, unknown> = { ...ready() }
      delete bare.target
      const body = { deployments: [bare] }
      const preview = recordedFetch({ ...standardRoutes(), [`GET ${latestUrl('preview', false, { branch: 'main' })}`]: { body } })
      const p = load(preview.fetch, { ...settings, target: 'preview' })
      const out = await p.apply('deploy', await p.plan('deploy', deployInput), { dryRun: false })
      expect(out.result?.state).toBe('ok')
      expect(JSON.parse(preview.calls.find((c) => c.url === redeployUrl)?.init.body ?? '{}')).toEqual({ name: 'example-site', deploymentId: 'dpl_madeUp001' })
      // The same answer under a production provider is no production deployment, so nothing is planned or sent.
      const production = recordedFetch({ ...standardRoutes(), [`GET ${branchUrl}`]: { body } })
      await expect(load(production.fetch).plan('deploy', deployInput)).rejects.toThrow(/no production deployment/)
      // And a plan made earlier is refused when the target has gone missing since.
      const { plan } = await planned()
      const later = await load(production.fetch).apply('deploy', plan, { dryRun: false })
      expect(later.result?.state).toBe('failed')
      expect(production.writes()).toBe(0)
    })

    it('refuses a branch with a part that is a dot, starts with a dot, or ends with a dot or .lock', async () => {
      const rec = recordedFetch(standardRoutes())
      const p = load(rec.fetch)
      for (const branch of ['a/.', './a', '.hidden', 'a/.b', 'a./b', 'a.', 'a//b', 'a.lock', '/a', 'a/', '-a']) {
        expect((await p.read('status', { branch })).state, branch).toBe('unknown')
        expect((await p.read('lastDeploy', { branch })).state, branch).toBe('unknown')
        await expect(p.plan('deploy', { branch }), branch).rejects.toThrow(/plain branch name/)
      }
      expect(rec.calls).toEqual([])
    })

    it('sends nothing when a newer deployment appeared, or the pinned one is no longer ready', async () => {
      const newer = { ...ready(), uid: 'dpl_madeUp009', state: 'ERROR', created: ready().created + 60_000 }
      for (const later of [[newer, ready()], [{ ...ready(), state: 'ERROR' }], [{ ...ready(), meta: { ...ready().meta, githubCommitSha: 'f'.repeat(40) } }], []]) {
        const { out, rec } = await applyAfter(later)
        expect(out.result?.state).toBe('failed')
        expect(rec.writes()).toBe(0)
      }
    })

    it('sends nothing for an edited plan', async () => {
      const { rec, p, plan } = await planned()
      const before = rec.calls.length
      const edits = [
        { ...plan, deploymentId: 'dpl_madeUp009' },
        { ...plan, commit: 'f'.repeat(40) },
        { ...plan, branch: 'dev' },
        { ...plan, summary: 'Do something small.' },
        { ...plan, steps: ['Look'] },
        { ...plan, reversible: true },
        { ...plan, deploymentId: undefined },
      ]
      for (const edited of edits) expect((await p.apply('deploy', edited, { dryRun: false })).result?.state).toBe('failed')
      expect(rec.calls).toHaveLength(before)
    })

    it('is unknown for any failure once the request was sent', async () => {
      const answers = [{ status: 403 }, { status: 500 }, { unreadable: true }, { status: 201, unreadable: true }, { body: { odd: true } }]
      for (const answer of answers) {
        const { rec, p, plan } = await planned({ ...standardRoutes(), [`POST ${redeployUrl}`]: answer })
        const out = await p.apply('deploy', plan, { dryRun: false })
        expect(out.result?.state, JSON.stringify(answer)).toBe('unknown')
        expect(out.result?.reason).toContain('check Vercel before trying again')
        expect(rec.writes()).toBe(1)
      }
    })

    it('scrubs the token and project from a network error', async () => {
      const { plan } = await planned()
      const leaky: FetchLike = async () => {
        throw new Error(`socket closed, header Bearer ${TOKEN}, project ${PROJECT_ID}`)
      }
      const out = await load(leaky).apply('deploy', plan, { dryRun: false })
      expect(out.result?.state).toBe('unknown')
      expect(JSON.stringify(out)).not.toContain(TOKEN)
      expect(JSON.stringify(out)).not.toContain(PROJECT_ID)
    })
  })

  it('shows no secret value in any reading', async () => {
    const p = load(recordedFetch(standardRoutes()).fetch, { ...settings, teamId: 'env:EXAMPLE_TEAM_ID' })
    const text = JSON.stringify([await p.read('status'), await p.read('lastDeploy'), await p.read('health', healthInput), await p.plan('deploy', deployInput)])
    for (const v of Object.values(env)) expect(text).not.toContain(v)
  })
})
