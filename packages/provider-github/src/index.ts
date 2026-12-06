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
  /** Base address of the API. Change it only for GitHub Enterprise. */
  apiUrl: string
}

/** The small part of `fetch` this provider uses. The global `fetch` fits. */
export type FetchLike = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface GithubOptions {
  /** Defaults to the global `fetch`. Tests pass a recorded one. */
  fetch?: FetchLike
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const REF = /^[A-Za-z0-9_.\-/]+$/

const settingsSchema: SettingsSchema<GithubSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (typeof o.repo !== 'string' || !REPO.test(o.repo)) throw new Error('repo is required as owner/name, for example "example-org/example-site"')
    if (!isSecretRef(o.token)) throw new Error('token must be a secret reference such as env:GITHUB_TOKEN')
    const branch = o.branch ?? 'main'
    if (typeof branch !== 'string' || !isSafeRef(branch)) throw new Error('branch must be a plain branch name such as "main"')
    const apiUrl = o.apiUrl ?? 'https://api.github.com'
    if (typeof apiUrl !== 'string' || !/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(apiUrl)) throw new Error('apiUrl must be an https address')
    return { repo: o.repo, token: o.token, branch, apiUrl: apiUrl.replace(/\/+$/, '') }
  },
}

function isSafeRef(ref: string): boolean {
  return REF.test(ref) && !ref.includes('..') && !ref.startsWith('/') && !ref.endsWith('/') && !ref.startsWith('-')
}

const encodeRef = (ref: string): string => ref.split('/').map(encodeURIComponent).join('/')

// A failure the provider can explain in one plain line.
class Explained extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

async function get(fetchFn: FetchLike, ctx: CallContext<GithubSettings>, path: string): Promise<unknown> {
  const token = await ctx.secrets.resolve(ctx.settings.token)
  let response
  try {
    response = await fetchFn(`${ctx.settings.apiUrl}${path}`, {
      method: 'GET',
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
  fetchFn: FetchLike,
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

export function createGithubProvider(options: GithubOptions = {}): Provider<GithubSettings> {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const repoPath = (ctx: CallContext<GithubSettings>): string => `/repos/${ctx.settings.repo}`

  return defineProvider<GithubSettings>({
    name: 'github',
    kind: 'source',
    settings: settingsSchema,
    can: {
      branches: read(fetchFn, async (ctx) => {
        const body = await get(fetchFn, ctx, `${repoPath(ctx)}/branches?per_page=100`)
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

      commit: read<{ branch?: string }>(fetchFn, async (ctx, input) => {
        const branch = refFrom(ctx, input)
        const body = await get(fetchFn, ctx, `${repoPath(ctx)}/commits/${encodeRef(branch)}`)
        if (!isRecord(body) || !isRecord(body.commit)) throw new Error('shape')
        const sha = str(body.sha)
        const message = str(body.commit.message)
        const author = isRecord(body.commit.committer) ? body.commit.committer : isRecord(body.commit.author) ? body.commit.author : undefined
        const date = author ? str(author.date) : undefined
        if (!sha || !message || !date) throw new Error('shape')
        const value: CommitInfo = { branch, sha, shortSha: sha.slice(0, 7), message: message.split('\n')[0] as string, date }
        return ok(value, ctx.now())
      }),

      pullRequests: read(fetchFn, async (ctx) => {
        const body = await get(fetchFn, ctx, `${repoPath(ctx)}/pulls?state=open&per_page=50`)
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
      compare: read<{ base?: string; head?: string }>(fetchFn, async (ctx, input) => {
        const base = input?.base
        const head = input?.head
        if (typeof base !== 'string' || typeof head !== 'string' || !isSafeRef(base) || !isSafeRef(head))
          throw new Explained('compare needs two plain branch names')
        const body = await get(fetchFn, ctx, `${repoPath(ctx)}/compare/${encodeRef(base)}...${encodeRef(head)}`)
        if (!isRecord(body) || typeof body.ahead_by !== 'number' || !Number.isInteger(body.ahead_by) || body.ahead_by < 0) throw new Error('shape')
        const value: WaitingInfo = { count: body.ahead_by }
        return ok(value, ctx.now())
      }),

      ci: read<{ branch?: string }>(fetchFn, async (ctx, input) => {
        const branch = refFrom(ctx, input)
        const body = await get(fetchFn, ctx, `${repoPath(ctx)}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=1`)
        if (!isRecord(body) || !Array.isArray(body.workflow_runs)) throw new Error('shape')
        const run: unknown = body.workflow_runs[0]
        if (run === undefined) return unknown(`no CI runs were found for ${branch}`, ctx.now())
        if (!isRecord(run)) throw new Error('shape')
        const status = str(run.status)
        const sha = str(run.head_sha)
        const url = str(run.html_url)
        const workflow = str(run.name) ?? 'workflow'
        if (typeof run.id !== 'number' || !status || !sha || !url) throw new Error('shape')
        const conclusion = str(run.conclusion) ?? null
        const value: CiInfo = { state: conclusion ?? status, url }
        if (status !== 'completed') return check(`${workflow} is ${status.replace('_', ' ')}`, value, ctx.now())
        if (conclusion === 'success') return ok(value, ctx.now())
        if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure') {
          return failed(`${workflow} ended with ${conclusion.replace('_', ' ')} on ${sha.slice(0, 7)}`, ctx.now())
        }
        return check(`${workflow} ended with ${conclusion ?? 'no result'}`, value, ctx.now())
      }),
    },
  })
}
