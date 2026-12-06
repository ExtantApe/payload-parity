import { describe, expect, it } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createGithubProvider, type FetchLike } from '../src/index.js'
import { API, compareUrl, failingFetch, fixture, recordedFetch, standardRoutes } from './recorded.js'

const TOKEN = 'ghp_madeUpTokenValue1234567890'
const settings = { repo: 'example-org/example-site', token: 'env:EXAMPLE_GITHUB_TOKEN' }
const sources = { env: { EXAMPLE_GITHUB_TOKEN: TOKEN } }

runProviderContract({
  makeProvider: (mode) => createGithubProvider({ fetch: mode === 'recorded' ? recordedFetch(standardRoutes()).fetch : failingFetch }),
  settings,
  invalidSettings: [
    {},
    { repo: 'no-slash', token: 'env:EXAMPLE_GITHUB_TOKEN' },
    { repo: 'example-org/example-site' },
    { repo: 'example-org/example-site', token: TOKEN },
    { repo: 'example-org/example-site', token: 'env:EXAMPLE_GITHUB_TOKEN', branch: '../escape' },
    { repo: 'example-org/example-site', token: 'env:EXAMPLE_GITHUB_TOKEN', apiUrl: 'http://insecure.example' },
  ],
  secrets: { env: { EXAMPLE_GITHUB_TOKEN: TOKEN } },
  inputs: { compare: { base: 'dev', head: 'feature/pond' } },
})

const load = (fetch: FetchLike, raw: unknown = settings) => createGithubProvider({ fetch }).load(raw, sources)

describe('github provider', () => {
  it('is a source and lists only reads', () => {
    const p = load(recordedFetch(standardRoutes()).fetch)
    expect(p.kind).toBe('source')
    expect(p.capabilities().sort()).toEqual(['branches', 'ci', 'commit', 'compare', 'pullRequests'])
    expect(p.capabilities().some((c) => p.isWrite(c))).toBe(false)
  })

  it('reads branches', async () => {
    const r = await load(recordedFetch(standardRoutes()).fetch).read('branches')
    expect(r.state).toBe('ok')
    expect(r.value).toEqual([
      { name: 'main', sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', protected: true },
      { name: 'dev', sha: '0f1e2d3c4b5a69788796a5b4c3d2e1f001122334', protected: false },
    ])
  })

  it('reads the commit, using the first line of the message and a short sha', async () => {
    const p = load(recordedFetch(standardRoutes()).fetch)
    const r = await p.read('commit')
    expect(r.value).toMatchObject({ branch: 'main', shortSha: 'a1b2c3d', message: 'Add the pond page', date: '2026-01-15T09:30:00Z' })
    expect((await p.read('commit', { branch: 'dev' })).value).toMatchObject({ branch: 'dev' })
  })

  it('reads open pull requests, and an empty list is a real answer', async () => {
    const r = await load(recordedFetch(standardRoutes()).fetch).read('pullRequests')
    expect(r.value).toEqual([
      { number: 12, title: 'Add the pond page', from: 'feature/pond', into: 'dev', draft: false, url: 'https://github.com/example-org/example-site/pull/12' },
      { number: 14, title: 'Fix footer spacing', from: 'fix/footer', into: 'dev', draft: true, url: 'https://github.com/example-org/example-site/pull/14' },
    ])
    const none = await load(recordedFetch({ [`${API}/pulls?state=open&per_page=50`]: { body: [] } }).fetch).read('pullRequests')
    expect(none.state).toBe('ok')
    expect(none.value).toEqual([])
  })

  describe('CI state', () => {
    const ci = (name: string, branch = 'main') =>
      load(recordedFetch({ [`${API}/actions/runs?branch=${branch}&per_page=1`]: { body: fixture(name) } }).fetch).read('ci', { branch })

    it('is ok after a green run', async () => {
      const r = await ci('runs-success')
      expect(r.state).toBe('ok')
      expect(r.value).toEqual({ state: 'success', url: 'https://github.com/example-org/example-site/actions/runs/9001' })
    })
    it('is failed after a red run, with no value', async () => {
      const r = await ci('runs-failure')
      expect(r.state).toBe('failed')
      expect(r.reason).toContain('failure')
      expect(r.value).toBeUndefined()
    })
    it('is check while a run is going', async () => {
      const r = await ci('runs-running')
      expect(r.state).toBe('check')
      expect(r.reason).toBe('CI is in progress')
      expect(r.value).toMatchObject({ state: 'in_progress' })
    })
    it('is unknown when no run exists, never green', async () => {
      const r = await ci('runs-none')
      expect(r.state).toBe('unknown')
      expect(r.reason).toBe('no CI runs were found for main')
    })
  })

  describe('compare', () => {
    it('counts the commits on head that base lacks, in the shape core expects', async () => {
      const p = load(recordedFetch(standardRoutes()).fetch)
      expect(await p.read('compare', { base: 'dev', head: 'feature/pond' })).toMatchObject({ state: 'ok', value: { count: 3 } })
    })
    it('gives ok with zero only when the answer says zero', async () => {
      const r = await load(recordedFetch(standardRoutes()).fetch).read('compare', { base: 'main', head: 'dev' })
      expect(r).toMatchObject({ state: 'ok', value: { count: 0 } })
    })
    it('is unknown for missing or odd branches, with no call, and for a missing branch at GitHub', async () => {
      const rec = recordedFetch(standardRoutes())
      const p = load(rec.fetch)
      for (const input of [undefined, {}, { base: 'main' }, { base: 'main', head: '-x' }, { base: 'a/' + '.'.repeat(2) + '/b', head: 'dev' }]) {
        expect((await p.read('compare', input)).state).toBe('unknown')
      }
      expect(rec.calls).toEqual([])
      expect((await p.read('compare', { base: 'main', head: 'nope' })).reason).toContain('(404)')
    })
    it('is unknown when the answer has no count', async () => {
      const r = await load(recordedFetch({ [compareUrl('main', 'dev')]: { body: { status: 'ahead' } } }).fetch).read('compare', { base: 'main', head: 'dev' })
      expect(r.state).toBe('unknown')
    })
  })

  describe('failures give unknown with a reason', () => {
    const cases: [string, number, string][] = [
      ['a refused token', 401, 'refused the token (401)'],
      ['a forbidden call', 403, '(403)'],
      ['a missing repository', 404, '(404)'],
      ['a server error', 502, 'answered 502'],
    ]
    for (const [name, status, text] of cases) {
      it(name, async () => {
        const r = await load(recordedFetch({ [`${API}/branches?per_page=100`]: { status } }).fetch).read('branches')
        expect(r.state).toBe('unknown')
        expect(r.reason).toContain(text)
        expect(r.value).toBeUndefined()
      })
    }

    it('an answer that is not JSON', async () => {
      const r = await load(recordedFetch({ [`${API}/branches?per_page=100`]: { unreadable: true } }).fetch).read('branches')
      expect(r).toMatchObject({ state: 'unknown', reason: 'GitHub gave an answer that could not be read' })
    })

    it('an answer with the wrong shape', async () => {
      const r = await load(recordedFetch({ [`${API}/branches?per_page=100`]: { body: [{ name: 'main' }] } }).fetch).read('branches')
      expect(r).toMatchObject({ state: 'unknown', reason: 'the GitHub answer did not have the expected shape' })
    })

    it('an empty branch list', async () => {
      const r = await load(recordedFetch({ [`${API}/branches?per_page=100`]: { body: [] } }).fetch).read('branches')
      expect(r.state).toBe('unknown')
    })

    it('a secret that is not available', async () => {
      const r = await createGithubProvider({ fetch: recordedFetch(standardRoutes()).fetch }).load(settings, { env: {} }).read('branches')
      expect(r.state).toBe('unknown')
      expect(r.reason).toContain('env:EXAMPLE_GITHUB_TOKEN')
    })

    it('a branch name that is not plain makes no call', async () => {
      const rec = recordedFetch(standardRoutes())
      const r = await load(rec.fetch).read('commit', { branch: '../../other' })
      expect(r.state).toBe('unknown')
      expect(rec.calls).toEqual([])
    })
  })

  describe('the token', () => {
    it('goes in the header and nowhere else', async () => {
      const rec = recordedFetch(standardRoutes())
      const p = load(rec.fetch)
      const out = [await p.read('branches'), await p.read('commit'), await p.read('pullRequests'), await p.read('ci')]
      expect(rec.calls.length).toBe(4)
      for (const c of rec.calls) {
        expect(c.url).not.toContain(TOKEN)
        expect(c.headers.authorization).toBe(`Bearer ${TOKEN}`)
      }
      expect(JSON.stringify(out)).not.toContain(TOKEN)
    })

    it('is scrubbed from a network error that repeats it', async () => {
      const leaky: FetchLike = async () => {
        throw new Error(`request to https://api.github.com failed, header Bearer ${TOKEN}`)
      }
      const r = await load(leaky).read('branches')
      expect(r.state).toBe('unknown')
      expect(JSON.stringify(r)).not.toContain(TOKEN)
      expect(r.reason).toContain('[secret]')
    })

    it('is refused as a plain value in settings, without being repeated', () => {
      expect(() => createGithubProvider().load({ ...settings, token: TOKEN }, sources)).toThrow(/secret reference/)
      try {
        createGithubProvider().load({ ...settings, token: TOKEN }, sources)
      } catch (e) {
        expect((e as Error).message).not.toContain(TOKEN)
      }
    })
  })
})
