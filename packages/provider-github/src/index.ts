import {
  check,
  defineProvider,
  failed,
  isSecretRef,
  ok,
  redact,
  SecretError,
  unknown,
  type CallContext,
  type Provider,
  type Reading,
  type SettingsSchema,
} from '@extantape/parity-provider-kit'

export interface GithubSettings {
  /** `owner/name`. Not a secret. */
  repo: string
  /** A secret reference such as `env:GITHUB_TOKEN`. */
  token: string
  /** The branch read when a call does not name one. */
  branch: string
  /** Base address of the API. Set it in your own config, and only for GitHub Enterprise. */
  apiUrl: string
  /** Must be true before the token is sent anywhere but api.github.com. */
  enterprise: boolean
  /** Narrows CI to one workflow, by file name such as `ci.yml`. */
  workflow?: string
}

/** The small part of `fetch` this provider uses. The global `fetch` fits. */
export type FetchLike = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; redirect: 'error'; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface GithubOptions {
  /** Defaults to the global `fetch`. Tests pass a recorded one. */
  fetch?: FetchLike
  /** How long one request may take, in milliseconds. Defaults to 30 seconds. */
  timeoutMs?: number
}

// The owner has no dots, and the name may not be "." or "..", so neither can step out of /repos.
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/
const REF = /^[A-Za-z0-9_.\-/]+$/
const WORKFLOW = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/

const settingsSchema: SettingsSchema<GithubSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (typeof o.repo !== 'string' || !REPO.test(o.repo)) throw new Error('repo is required as owner/name, for example "example-org/example-site"')
    if (!isSecretRef(o.token)) throw new Error('token must be a secret reference such as env:GITHUB_TOKEN')
    const branch = o.branch ?? 'main'
    if (typeof branch !== 'string' || !isSafeRef(branch)) throw new Error('branch must be a plain branch name such as "main"')
    const enterprise = o.enterprise ?? false
    if (typeof enterprise !== 'boolean') throw new Error('enterprise must be true or false')
    const apiUrl = apiAddress(o.apiUrl ?? 'https://api.github.com', enterprise)
    const out: GithubSettings = { repo: o.repo, token: o.token, branch, apiUrl, enterprise }
    if (o.workflow !== undefined) {
      if (typeof o.workflow !== 'string' || !WORKFLOW.test(o.workflow)) throw new Error('workflow must be a workflow file name such as "ci.yml"')
      out.workflow = o.workflow
    }
    return out
  },
}

// The token goes to this address, so it is parsed, and what was checked is what gets used.
function apiAddress(value: unknown, enterprise: boolean): string {
  let url: URL | undefined
  try {
    url = typeof value === 'string' ? new URL(value) : undefined
  } catch {
    url = undefined
  }
  if (!url || url.protocol !== 'https:') throw new Error('apiUrl must be an https address')
  if (url.username || url.password || url.search || url.hash) throw new Error('apiUrl must have no user name, password, query or fragment')
  if (url.host !== 'api.github.com' && !enterprise)
    throw new Error('apiUrl is not api.github.com; set enterprise: true to send the token to your GitHub Enterprise host')
  return url.href.replace(/\/+$/, '')
}

// A plain branch name, by git's own rules for the parts between slashes: none is empty, starts with a
// dot, or ends with a dot or ".lock".
function isSafeRef(ref: string): boolean {
  if (!REF.test(ref) || ref.includes('..') || ref.startsWith('-')) return false
  return ref.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
}

const encodeRef = (ref: string): string => ref.split('/').map(encodeURIComponent).join('/')

// A failure the provider can explain in one plain line.
class Explained extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const words = (s: string): string => s.replaceAll('_', ' ')

async function get(fetchFn: FetchLike, timeoutMs: number, ctx: CallContext<GithubSettings>, path: string): Promise<unknown> {
  const token = await ctx.secrets.resolve(ctx.settings.token)
  let response
  try {
    response = await fetchFn(`${ctx.settings.apiUrl}${path}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    })
  } catch (e) {
    const why = e instanceof Error && e.message ? redact(e.message, [token]) : 'no reason given'
    throw new Explained(`GitHub could not be reached (${why})`)
  }
  if (!response.ok) {
    if (response.status === 401) throw new Explained('GitHub refused the token (401)')
    if (response.status === 403) throw new Explained('GitHub refused the request (403): the token may lack access, or the rate limit is used up')
    if (response.status === 404) throw new Explained('GitHub did not find the repository, branch or token access (404)')
    throw new Explained(`GitHub answered ${response.status}`)
  }
  try {
    return await response.json()
  } catch {
    throw new Explained('GitHub gave an answer that could not be read')
  }
}

// Wraps a read so every failure becomes an unknown reading with a plain reason.
function read<I>(
  run: (ctx: CallContext<GithubSettings>, input: I | undefined) => Promise<Reading>,
): (ctx: CallContext<GithubSettings>, input?: I) => Promise<Reading> {
  return async (ctx, input) => {
    try {
      return await run(ctx, input)
    } catch (e) {
      if (e instanceof Explained || e instanceof SecretError) return unknown(e.message, ctx.now())
      return unknown('the GitHub answer did not have the expected shape', ctx.now())
    }
  }
}

function refFrom(ctx: CallContext<GithubSettings>, input: { branch?: string } | undefined): string {
  const ref = input?.branch ?? ctx.settings.branch
  if (typeof ref !== 'string' || !isSafeRef(ref)) throw new Explained('the branch name is not a plain branch name')
  return ref
}

export interface BranchInfo {
  name: string
  sha: string
  protected: boolean
}

export interface CommitInfo {
  branch: string
  sha: string
  shortSha: string
  message: string
  date: string
}

export interface PullRequestInfo {
  number: number
  title: string
  from: string
  into: string
  draft: boolean
  url: string
}

/** What core reads for CI (CiInfo). `state` is the run's conclusion, or its status while it runs. */
export interface CiInfo {
  state: string
  url?: string
}

/** What core reads for changes waiting (WaitingInfo). */
export interface WaitingInfo {
  count: number
}

const FAILURES = ['failure', 'timed_out', 'startup_failure']

interface Run {
  /** One workflow and the event that started it. */
  key: string
  workflow: string
  status: string
  conclusion: string | undefined
  sha: string
  url: string
}

function toRun(raw: unknown): Run {
  if (!isRecord(raw)) throw new Error('shape')
  const status = str(raw.status)
  const sha = str(raw.head_sha)
  const url = str(raw.html_url)
  const workflow = str(raw.name) ?? 'workflow'
  if (typeof raw.id !== 'number' || !status || !sha || !url) throw new Error('shape')
  const id = typeof raw.workflow_id === 'number' ? String(raw.workflow_id) : workflow
  return { key: `${id}/${str(raw.event) ?? ''}`, workflow, status, conclusion: str(raw.conclusion), sha, url }
}

export function createGithubProvider(options: GithubOptions = {}): Provider<GithubSettings> {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const timeoutMs = options.timeoutMs ?? 30_000
  const api = (ctx: CallContext<GithubSettings>, path: string): Promise<unknown> => get(fetchFn, timeoutMs, ctx, path)
  const repoPath = (ctx: CallContext<GithubSettings>): string => `/repos/${ctx.settings.repo}`

  return defineProvider<GithubSettings>({
    name: 'github',
    kind: 'source',
    settings: settingsSchema,
    can: {
      branches: read(async (ctx) => {
        const body = await api(ctx, `${repoPath(ctx)}/branches?per_page=100`)
        if (!Array.isArray(body)) throw new Error('shape')
        const list: BranchInfo[] = body.map((b: unknown) => {
          if (!isRecord(b) || !isRecord(b.commit)) throw new Error('shape')
          const name = str(b.name)
          const sha = str(b.commit.sha)
          if (!name || !sha) throw new Error('shape')
          return { name, sha, protected: b.protected === true }
        })
        if (list.length === 0) return unknown('GitHub listed no branches', ctx.now())
        return ok(list, ctx.now())
      }),

      commit: read<{ branch?: string }>(async (ctx, input) => {
        const branch = refFrom(ctx, input)
        const body = await api(ctx, `${repoPath(ctx)}/commits/${encodeRef(branch)}`)
        if (!isRecord(body) || !isRecord(body.commit)) throw new Error('shape')
        const sha = str(body.sha)
        const message = str(body.commit.message)
        const author = isRecord(body.commit.committer) ? body.commit.committer : isRecord(body.commit.author) ? body.commit.author : undefined
        const date = author ? str(author.date) : undefined
        if (!sha || !message || !date) throw new Error('shape')
        const value: CommitInfo = { branch, sha, shortSha: sha.slice(0, 7), message: message.split('\n')[0] as string, date }
        return ok(value, ctx.now())
      }),

      pullRequests: read(async (ctx) => {
        const body = await api(ctx, `${repoPath(ctx)}/pulls?state=open&per_page=50`)
        if (!Array.isArray(body)) throw new Error('shape')
        const list: PullRequestInfo[] = body.map((p: unknown) => {
          if (!isRecord(p) || !isRecord(p.head) || !isRecord(p.base)) throw new Error('shape')
          const title = str(p.title)
          const from = str(p.head.ref)
          const into = str(p.base.ref)
          const url = str(p.html_url)
          if (typeof p.number !== 'number' || !title || !from || !into || !url) throw new Error('shape')
          return { number: p.number, title, from, into, draft: p.draft === true, url }
        })
        // An empty list is a real answer here: the call worked and nothing is open.
        return ok(list, ctx.now())
      }),

      // Commits on `head` that `base` does not have yet. Core asks with the next environment's branch as base.
      compare: read<{ base?: string; head?: string }>(async (ctx, input) => {
        const base = input?.base
        const head = input?.head
        if (typeof base !== 'string' || typeof head !== 'string' || !isSafeRef(base) || !isSafeRef(head))
          throw new Explained('compare needs two plain branch names')
        const body = await api(ctx, `${repoPath(ctx)}/compare/${encodeRef(base)}...${encodeRef(head)}`)
        if (!isRecord(body) || typeof body.ahead_by !== 'number' || !Number.isInteger(body.ahead_by) || body.ahead_by < 0) throw new Error('shape')
        const value: WaitingInfo = { count: body.ahead_by }
        return ok(value, ctx.now())
      }),

      // CI for the commit at the head of the branch, so an older green run never stands in for it.
      ci: read<{ branch?: string }>(async (ctx, input) => {
        const branch = refFrom(ctx, input)
        const head = await api(ctx, `${repoPath(ctx)}/commits/${encodeRef(branch)}`)
        const sha = isRecord(head) ? str(head.sha) : undefined
        if (!sha) throw new Error('shape')
        const runsPath = ctx.settings.workflow ? `/actions/workflows/${encodeURIComponent(ctx.settings.workflow)}/runs` : '/actions/runs'
        const body = await api(ctx, `${repoPath(ctx)}${runsPath}?branch=${encodeURIComponent(branch)}&head_sha=${encodeURIComponent(sha)}&per_page=100`)
        if (!isRecord(body) || !Array.isArray(body.workflow_runs)) throw new Error('shape')
        const all = body.workflow_runs.map(toRun)
        // GitHub lists newest first. Only the newest run of each workflow and event counts.
        const newest = new Map<string, Run>()
        for (const r of all) if (r.sha === sha && !newest.has(r.key)) newest.set(r.key, r)
        const runs = [...newest.values()]
        const first = runs[0]
        if (!first) return unknown(`no CI runs were found for the latest commit on ${branch}`, ctx.now())

        const bad = runs.find((r) => r.status === 'completed' && FAILURES.includes(r.conclusion ?? ''))
        if (bad) return failed(`${bad.workflow} ended with ${words(bad.conclusion as string)} on ${sha.slice(0, 7)}`, ctx.now())
        const going = runs.find((r) => r.status !== 'completed')
        if (going) return check(`${going.workflow} is ${words(going.status)}`, { state: going.status, url: going.url }, ctx.now())
        const value = (r: Run): CiInfo => ({ state: r.conclusion ?? r.status, url: r.url })
        const passed = runs.find((r) => r.conclusion === 'success')
        const other = runs.find((r) => !['success', 'skipped', 'neutral'].includes(r.conclusion ?? '')) ?? (passed ? undefined : first)
        if (other) return check(`${other.workflow} ended with ${words(other.conclusion ?? 'no result')}`, value(other), ctx.now())
        if (typeof body.total_count === 'number' && body.total_count > all.length)
          return check('not every CI run for this commit was read', value(passed as Run), ctx.now())
        return ok(value(passed as Run), ctx.now())
      }),
    },
  })
}
