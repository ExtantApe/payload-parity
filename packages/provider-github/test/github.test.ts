import { describe, expect, it } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createGithubProvider, type FetchLike } from '../src/index.js'
import { API, DEV_SHA, MAIN_SHA, compareUrl, failingFetch, fixture, recordedFetch, runsUrl, standardRoutes } from './recorded.js'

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
    type RunBody = Record<string, unknown>
    // The branch head, then the runs listed for that commit.
    const routes = (body: unknown, sha = MAIN_SHA) => ({ [`${API}/commits/main`]: { body: { sha } }, [runsUrl('main', sha)]: { body } })
    const ci = (name: string) => {
      const body = fixture(name) as { workflow_runs: { head_sha: string }[] }
      return load(recordedFetch(routes(body, body.workflow_runs[0]?.head_sha ?? MAIN_SHA)).fetch).read('ci', { branch: 'main' })
    }
    const run = (more: RunBody): RunBody => ({ id: 1, workflow_id: 1, name: 'CI', status: 'completed', conclusion: 'success', head_sha: MAIN_SHA, html_url: 'https://github.com/example-org/example-site/actions/runs/1', ...more })
    const ciOf = (runs: RunBody[], more: object = {}) => load(recordedFetch(routes({ workflow_runs: runs, ...more })).fetch).read('ci')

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
      expect(r.reason).toBe('no CI runs were found for the latest commit on main')
    })
    it('ignores a green run for an older commit', async () => {
      expect((await ciOf([run({ head_sha: DEV_SHA })])).state).toBe('unknown')
    })
    it('weighs every workflow on the commit, newest run of each', async () => {
      const green = run({})
      const red = run({ id: 2, workflow_id: 2, name: 'Lint', conclusion: 'failure' })
      expect((await ciOf([green, red])).reason).toBe('Lint ended with failure on a1b2c3d')
      expect((await ciOf([green, run({ id: 3, workflow_id: 2, status: 'queued', conclusion: null })])).state).toBe('check')
      expect((await ciOf([green, run({ id: 4, conclusion: 'failure' })])).state).toBe('ok')
      expect((await ciOf([run({ conclusion: 'skipped' })])).state).toBe('check')
      expect((await ciOf([green, run({ id: 5, workflow_id: 2, conclusion: 'skipped' })])).state).toBe('ok')
      expect((await ciOf([green], { total_count: 101 })).reason).toBe('not every CI run for this commit was read')
    })
    it('writes every underscore as a space', async () => {
      expect((await ciOf([run({ conclusion: 'action_required' })])).reason).toBe('CI ended with action required')
      expect((await ciOf([run({ status: 'waiting_for_review', conclusion: null })])).reason).toBe('CI is waiting for review')
    })
    it('can be narrowed to one workflow', async () => {
      const url = runsUrl('main', MAIN_SHA, 'actions/workflows/ci.yml/runs')
      const rec = recordedFetch({ [`${API}/commits/main`]: { body: { sha: MAIN_SHA } }, [url]: { body: fixture('runs-success') } })
      expect((await load(rec.fetch, { ...settings, workflow: 'ci.yml' }).read('ci')).state).toBe('ok')
      expect(rec.calls[1]?.url).toBe(url)
    })
  })

  describe('where the token may go', () => {
    const at = (more: object) => () => createGithubProvider().load({ ...settings, ...more }, sources)

    it('is api.github.com unless Enterprise is turned on', () => {
      for (const apiUrl of ['https://git.example.com/api/v3', 'https://api.github.com.example.com', 'https://api.github.com:8443', 'https://api.github.com.']) {
        expect(at({ apiUrl }), apiUrl).toThrow(/enterprise: true/)
      }
      expect(at({ apiUrl: 'https://git.example.com/api/v3', enterprise: 'yes' })).toThrow(/enterprise must be true or false/)
      expect(at({ apiUrl: 'https://git.example.com/api/v3', enterprise: true })().settings.apiUrl).toBe('https://git.example.com/api/v3')
      expect(at({ apiUrl: 'https://API.GitHub.com:443/' })().settings.apiUrl).toBe('https://api.github.com')
    })

    it('never holds a user name, password, query or fragment, even with Enterprise on', () => {
      for (const apiUrl of ['https://api.github.com@example.com', 'https://user:pass@example.com','https://api.github.com?x=1', 'https://api.github.com#x']) {
        expect(at({ apiUrl, enterprise: true }), apiUrl).toThrow(/no user name, password/)
      }
    })

    it('comes from the settings only, and requests refuse redirects and time out', async () => {
      let seen: { url: string; redirect: string } | undefined
      const slow: FetchLike = (url, init) => {
        seen = { url, redirect: init.redirect }
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('timed out'))))
      }
      const r = await createGithubProvider({ fetch: slow, timeoutMs: 5 }).load(settings, sources).read('commit', { apiUrl: 'https://git.example.com' })
      expect(r).toMatchObject({ state: 'unknown', reason: 'GitHub could not be reached (timed out)' })
      expect(seen).toEqual({ url: `${API}/commits/main`, redirect: 'error' })
    })

    it('refuses a repo or workflow that could step to another path', () => {
      const up = '.'.repeat(2)
      for (const repo of [`${up}/${up}`, `${up}/site`, `org/${up}`, 'org/.', './site', 'a.b/site']) expect(at({ repo }), repo).toThrow(/owner\/name/)
      expect(at({ repo: 'example-org/.github' })).not.toThrow()
      for (const workflow of [`${up}/x.yml`, 'a/b.yml', 'ci', '.yml']) expect(at({ workflow }), workflow).toThrow(/workflow file name/)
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
    it('refuses a branch with a part that is a dot, starts with a dot, or ends with a dot or .lock', async () => {
      const rec = recordedFetch(standardRoutes())
      const p = load(rec.fetch)
      for (const head of ['a/.', './a', '.hidden', 'a/.b', 'a./b', 'a.', 'a//b', 'a.lock', 'a.lock/b', '/a', 'a/']) {
        expect((await p.read('compare', { base: 'main', head })).state, head).toBe('unknown')
        expect((await p.read('ci', { branch: head })).state, head).toBe('unknown')
      }
      expect(rec.calls).toEqual([])
      expect(() => createGithubProvider({ fetch: rec.fetch }).load({ ...settings, branch: 'a/.' }, sources)).toThrow(/plain branch name/)
      // Dots inside a part are fine.
      expect((await p.read('compare', { base: 'dev', head: 'feature/pond' })).state).toBe('ok')
      expect(() => createGithubProvider({ fetch: rec.fetch }).load({ ...settings, branch: 'release/1.2.x' }, sources)).not.toThrow()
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
      expect(rec.calls.length).toBe(5)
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
