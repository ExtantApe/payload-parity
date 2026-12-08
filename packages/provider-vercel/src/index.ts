import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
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
  type Plan,
  type Provider,
  type Reading,
  type SettingsSchema,
} from '@extantape/parity-provider-kit'

export interface VercelSettings {
  /** A secret reference such as `env:EXAMPLE_PROJECT_ID`. */
  projectId: string
  /** A secret reference such as `env:EXAMPLE_VERCEL_TOKEN`. */
  token: string
  /** Optional secret reference for a team account. */
  teamId?: string
  /** Which deployments this provider reads and redeploys. One provider per environment. */
  target: 'production' | 'preview'
}

export interface FetchInit {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  /** API calls fail on a redirect. The health check does not follow one. */
  redirect: 'error' | 'manual'
  signal: AbortSignal
}

/** The small part of `fetch` this provider uses. The global `fetch` fits. */
export type FetchLike = (url: string, init: FetchInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** Every address a host name resolves to. `lookup` from `node:dns/promises` with `all: true` fits. */
export type LookupLike = (hostname: string) => Promise<{ address: string }[]>

export interface VercelOptions {
  /** Defaults to the global `fetch`. Tests pass a recorded one. */
  fetch?: FetchLike
  /** Resolves a health host name before the request. Defaults to the system's lookup. Tests pass a made-up one. */
  lookup?: LookupLike
  /** How long one request may take, in milliseconds. Defaults to 30 seconds. */
  timeoutMs?: number
}

interface Http {
  fetch: FetchLike
  timeoutMs: number
}

export const API = 'https://api.vercel.com'

const optionalRef = (o: Record<string, unknown>, key: string): string | undefined => {
  if (o[key] === undefined) return undefined
  if (!isSecretRef(o[key])) throw new Error(`${key} must be a secret reference such as env:EXAMPLE_${key.toUpperCase()}`)
  return o[key]
}

const settingsSchema: SettingsSchema<VercelSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (!isSecretRef(o.projectId)) throw new Error('projectId must be a secret reference such as env:EXAMPLE_PROJECT_ID')
    if (!isSecretRef(o.token)) throw new Error('token must be a secret reference such as env:EXAMPLE_VERCEL_TOKEN')
    if (o.target !== 'production' && o.target !== 'preview') throw new Error('target must be "production" or "preview"')
    const out: VercelSettings = { projectId: o.projectId, token: o.token, target: o.target }
    const teamId = optionalRef(o, 'teamId')
    if (teamId) out.teamId = teamId
    return out
  },
}

// A failure the provider can explain in one plain line.
class Explained extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

interface Secrets {
  token: string
  projectId: string
  teamId?: string
}

async function resolveAll(ctx: CallContext<VercelSettings>): Promise<Secrets> {
  const s: Secrets = {
    token: await ctx.secrets.resolve(ctx.settings.token),
    projectId: await ctx.secrets.resolve(ctx.settings.projectId),
  }
  if (ctx.settings.teamId) s.teamId = await ctx.secrets.resolve(ctx.settings.teamId)
  return s
}

const withTeam = (path: string, s: Secrets): string => (s.teamId ? `${path}${path.includes('?') ? '&' : '?'}teamId=${encodeURIComponent(s.teamId)}` : path)

async function call(http: Http, s: Secrets, path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${s.token}` }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  let response
  try {
    const request: FetchInit = { method: init.method, headers, redirect: 'error', signal: AbortSignal.timeout(http.timeoutMs) }
    if (init.body !== undefined) request.body = JSON.stringify(init.body)
    response = await http.fetch(`${API}${withTeam(path, s)}`, request)
  } catch (e) {
    const why = e instanceof Error && e.message ? redact(e.message, [s.token, s.projectId, ...(s.teamId ? [s.teamId] : [])]) : 'no reason given'
    throw new Explained(`Vercel could not be reached (${why})`)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Explained(`Vercel refused the token (${response.status})`)
    if (response.status === 404) throw new Explained('Vercel did not find the project (404)')
    if (response.status === 429) throw new Explained('Vercel is limiting requests (429)')
    throw new Explained(`Vercel answered ${response.status}`)
  }
  try {
    return await response.json()
  } catch {
    throw new Explained('Vercel gave an answer that could not be read')
  }
}

export interface DeploymentInfo {
  id: string
  url: string
  state: string
  target: string
  commit?: string
  shortCommit?: string
  branch?: string
  version?: string
  /** ISO time the deployment was created. This is the deploy time. */
  deployedAt: string
  /** ISO time it became ready, when it has. */
  readyAt?: string
}

function toDeployment(raw: unknown): DeploymentInfo {
  if (!isRecord(raw)) throw new Error('shape')
  const id = str(raw.uid) ?? str(raw.id)
  const url = str(raw.url)
  const state = str(raw.state) ?? str(raw.readyState)
  if (!id || !url || !state || typeof raw.created !== 'number') throw new Error('shape')
  const meta = isRecord(raw.meta) ? raw.meta : {}
  const info: DeploymentInfo = {
    id,
    url: `https://${url}`,
    state,
    // Vercel gives a preview deployment no target.
    target: str(raw.target) ?? 'preview',
    deployedAt: new Date(raw.created).toISOString(),
  }
  const commit = str(meta.githubCommitSha)
  if (commit) {
    info.commit = commit
    info.shortCommit = commit.slice(0, 7)
  }
  const branch = str(meta.githubCommitRef)
  if (branch) info.branch = branch
  const version = str(meta.version)
  if (version) info.version = version
  if (typeof raw.ready === 'number') info.readyAt = new Date(raw.ready).toISOString()
  return info
}

interface Filter {
  branch?: string
  state?: 'READY'
}

// The newest deployment for the target that also matches the filter. The answer is filtered here as
// well, so a filter the service ignored cannot let another deployment through.
async function latest(http: Http, s: Secrets, target: string, filter: Filter): Promise<DeploymentInfo | undefined> {
  let path = `/v7/deployments?projectId=${encodeURIComponent(s.projectId)}&target=${target}`
  if (filter.branch) path += `&branch=${encodeURIComponent(filter.branch)}`
  if (filter.state) path += `&state=${filter.state}`
  const body = await call(http, s, `${path}&limit=20`, { method: 'GET' })
  if (!isRecord(body) || !Array.isArray(body.deployments)) throw new Error('shape')
  return body.deployments
    .map(toDeployment)
    .filter((d) => d.target === target && (!filter.branch || d.branch === filter.branch) && (!filter.state || d.state === filter.state))
    .sort((a, b) => b.deployedAt.localeCompare(a.deployedAt))[0]
}

// A plain branch name, by git's own rules for the parts between slashes: none is empty, starts with a
// dot, or ends with a dot or ".lock".
const BRANCH_TEXT = /^(?![-/])(?!.*\.\.)[A-Za-z0-9_.\-/]+(?<!\/)$/
const BRANCH = {
  test: (branch: string): boolean =>
    BRANCH_TEXT.test(branch) && branch.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')),
}

// The branch a call names, or undefined when it names none.
function branchFrom(input: unknown): string | undefined {
  const branch = isRecord(input) ? input.branch : undefined
  if (branch === undefined) return undefined
  if (typeof branch !== 'string' || !BRANCH.test(branch)) throw new Explained('the branch name is not a plain branch name')
  return branch
}

function explain(e: unknown, wrongShape: string): string {
  if (e instanceof Explained || e instanceof SecretError) return e.message
  return wrongShape
}

type Latest = { kind: 'found'; info: DeploymentInfo } | { kind: 'none'; reason: string }

// Reads the latest deployment for the configured target.
async function latestFor(ctx: CallContext<VercelSettings>, http: Http, input: unknown, state?: 'READY'): Promise<Latest> {
  const branch = branchFrom(input)
  const s = await resolveAll(ctx)
  const info = await latest(http, s, ctx.settings.target, { ...(branch ? { branch } : {}), ...(state ? { state } : {}) })
  if (info) return { kind: 'found', info }
  const what = `${state ? 'ready ' : ''}${ctx.settings.target} deployment`
  return { kind: 'none', reason: `Vercel has no ${what} for this project${branch ? ` on ${branch}` : ''}` }
}

// Maps how a deployment ended onto a reading. A failed deployment carries no value.
function byState(info: DeploymentInfo, value: unknown, ctx: CallContext<VercelSettings>): Reading {
  switch (info.state) {
    case 'READY':
      return ok(value, ctx.now())
    case 'BUILDING':
    case 'QUEUED':
    case 'INITIALIZING':
      return check(`the latest deployment is ${info.state.toLowerCase()}`, value, ctx.now())
    case 'ERROR':
    case 'CANCELED':
      return failed(`the latest deployment ended as ${info.state.toLowerCase()}`, ctx.now())
    default:
      return unknown(`the latest deployment is in a state Parity does not know (${info.state})`, ctx.now())
  }
}

// What a deploy plan is pinned to.
interface Pin {
  deploymentId: string
  commit: string
  branch: string
}

type DeployPlan = Plan & Pin

function deployPlan(settings: VercelSettings, pin: Pin): DeployPlan {
  const target = settings.target
  return {
    kind: 'plan',
    action: 'deploy',
    summary: `Build commit ${pin.commit.slice(0, 7)} from ${pin.branch} again on Vercel, for ${target}.`,
    steps: [
      `Check that deployment ${pin.deploymentId} (commit ${pin.commit}) is still the latest ${target} deployment of the project named by ${settings.projectId} on ${pin.branch}, and is ready`,
      `Ask Vercel to build that deployment again for ${target}`,
    ],
    reversible: false,
    ...pin,
  }
}

// Addresses that point back at this machine, at its local link, into a private network, at a
// multicast group or at a range set aside for special use, in both families. IPv4-mapped IPv6
// addresses are matched by the IPv4 rules. The IPv6 ranges that wrap an IPv4 address (6to4, the
// translated and NAT64 forms, Teredo) are refused whole, so the address inside is never decoded.
const LOCAL = new BlockList()
LOCAL.addSubnet('0.0.0.0', 8, 'ipv4')
LOCAL.addSubnet('10.0.0.0', 8, 'ipv4')
LOCAL.addSubnet('100.64.0.0', 10, 'ipv4')
LOCAL.addSubnet('127.0.0.0', 8, 'ipv4')
LOCAL.addSubnet('169.254.0.0', 16, 'ipv4')
LOCAL.addSubnet('172.16.0.0', 12, 'ipv4')
LOCAL.addSubnet('192.0.0.0', 24, 'ipv4')
LOCAL.addSubnet('192.168.0.0', 16, 'ipv4')
LOCAL.addSubnet('198.18.0.0', 15, 'ipv4')
LOCAL.addSubnet('224.0.0.0', 4, 'ipv4')
// 240.0.0.0/4 also holds the broadcast address, 255.255.255.255.
LOCAL.addSubnet('240.0.0.0', 4, 'ipv4')
LOCAL.addSubnet('::', 96, 'ipv6')
LOCAL.addSubnet('::ffff:0:0:0', 96, 'ipv6')
LOCAL.addSubnet('64:ff9b::', 96, 'ipv6')
LOCAL.addSubnet('64:ff9b:1::', 48, 'ipv6')
LOCAL.addSubnet('2001::', 32, 'ipv6')
LOCAL.addSubnet('2002::', 16, 'ipv6')
LOCAL.addSubnet('fc00::', 7, 'ipv6')
LOCAL.addSubnet('fe80::', 10, 'ipv6')
// fec0::/10 is the old site-local range. It is deprecated, but some networks still route it.
LOCAL.addSubnet('fec0::', 10, 'ipv6')
LOCAL.addSubnet('ff00::', 8, 'ipv6')

const NOT_CHECKED = 'the health address points at this machine, its local link or a private network, which is not checked'

const bareHost = (hostname: string): string => hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()

const isLocalAddress = (address: string): boolean => {
  const family = isIP(address)
  return family !== 0 && LOCAL.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

function isLocalHost(hostname: string): boolean {
  const host = bareHost(hostname)
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain' || host === 'ip6-localhost') return true
  return isLocalAddress(host)
}

// A name can resolve to an address the rules above refuse, so every address it resolves to is checked
// before the request. The request looks the name up again by itself, so a name server that answers
// differently the second time is not caught here.
async function checkResolved(lookup: LookupLike, address: string): Promise<void> {
  const host = bareHost(new URL(address).hostname)
  if (isIP(host) !== 0) return
  let found: { address: string }[]
  try {
    found = await lookup(host)
  } catch {
    throw new Explained('the health address could not be looked up')
  }
  if (!Array.isArray(found) || found.length === 0) throw new Explained('the health address could not be looked up')
  // An answer that is not an address is refused too.
  if (found.some((a) => typeof a?.address !== 'string' || isIP(a.address) === 0 || isLocalAddress(a.address))) throw new Explained(NOT_CHECKED)
}

function parseHttp(text: string): URL {
  const url = new URL(text)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Explained('the health address is not an http or https address')
  if (url.username || url.password) throw new Explained('the health address must not hold a user name or password')
  if (isLocalHost(url.hostname)) throw new Explained(NOT_CHECKED)
  return url
}

function isPlainPath(path: string): boolean {
  if (path === '') return true
  if (!path.startsWith('/') || /[\s#\\]/.test(path)) return false
  return (path.split('?')[0] as string).split('/').every((segment) => {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return false
    }
    // A "%" left after decoding means the text was encoded twice.
    return decoded !== '.' && decoded !== '..' && !/[/\\%]/.test(decoded)
  })
}

function healthAddress(base: string, path: string): string {
  if (!isPlainPath(path)) throw new Explained('the health path must start with a slash and be a plain path')
  const root = parseHttp(base)
  if (path === '') return root.href
  if (root.search || root.hash) throw new Explained('the health address has a query or fragment, so no path can be added')
  const full = parseHttp(root.href.replace(/\/+$/, '') + path)
  if (full.origin !== root.origin) throw new Explained('the health path must start with a slash and be a plain path')
  return full.href
}

export function createVercelProvider(options: VercelOptions = {}): Provider<VercelSettings> {
  const http: Http = {
    fetch: options.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    timeoutMs: options.timeoutMs ?? 30_000,
  }
  const lookup: LookupLike = options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true }))

  return defineProvider<VercelSettings>({
    name: 'vercel',
    kind: 'host',
    settings: settingsSchema,
    can: {
      // The version and commit that are live: the latest ready deployment (VersionInfo).
      async status(ctx, input?: { branch?: string }): Promise<Reading> {
        try {
          const d = await latestFor(ctx, http, input, 'READY')
          if (d.kind === 'none') return unknown(d.reason, ctx.now())
          const { info } = d
          const value = { ...(info.version ? { version: info.version } : {}), ...(info.commit ? { commit: info.commit } : {}) }
          const missing = [info.version ? '' : 'version', info.commit ? '' : 'commit'].filter(Boolean)
          if (missing.length > 0) return check(`the deployment has no ${missing.join(' or ')} recorded`, value, ctx.now())
          return ok(value, ctx.now())
        } catch (e) {
          return unknown(explain(e, 'the Vercel answer did not have the expected shape'), ctx.now())
        }
      },

      // When the latest deployment was made and how it ended (DeployInfo).
      async lastDeploy(ctx, input?: { branch?: string }): Promise<Reading> {
        try {
          const d = await latestFor(ctx, http, input)
          if (d.kind === 'none') return unknown(d.reason, ctx.now())
          const { info } = d
          return byState(info, { at: info.deployedAt, state: info.state.toLowerCase(), id: info.id }, ctx)
        } catch (e) {
          return unknown(explain(e, 'the Vercel answer did not have the expected shape'), ctx.now())
        }
      },

      // Is the site answering? The address arrives as a secret reference in the input. Sends no token
      // to it and follows no redirect. Gives HealthInfo.
      async health(ctx, input?: { url?: string; path?: string }): Promise<Reading> {
        let base: string
        try {
          if (!input?.url) return unknown('no health address was given', ctx.now())
          if (!isSecretRef(input.url)) return unknown('the health address must be a secret reference such as env:EXAMPLE_SITE_URL', ctx.now())
          base = await ctx.secrets.resolve(input.url)
        } catch (e) {
          return unknown(explain(e, 'the health address could not be read'), ctx.now())
        }
        let url: string
        try {
          url = healthAddress(base, input.path ?? '')
          await checkResolved(lookup, url)
        } catch (e) {
          return unknown(explain(e, 'the health address is not an http or https address'), ctx.now())
        }
        const started = ctx.now().getTime()
        let response
        try {
          response = await http.fetch(url, { method: 'GET', headers: {}, redirect: 'manual', signal: AbortSignal.timeout(http.timeoutMs) })
        } catch {
          return unknown('the health address did not answer', ctx.now())
        }
        const ms = Math.max(0, ctx.now().getTime() - started)
        if (response.ok) return ok({ up: true, statusCode: response.status, ms }, ctx.now())
        const redirected = response.status >= 300 && response.status < 400
        return failed(`the health address answered ${response.status}${redirected ? ', a redirect, which is not followed' : ''}`, ctx.now())
      },

      // Builds one named deployment again. The plan pins it, and apply refuses if anything moved.
      deploy: {
        async plan(ctx: CallContext<VercelSettings>, input?: { branch?: string }): Promise<Plan> {
          const branch = branchFrom(input)
          if (!branch) throw new Error('the branch to deploy is required')
          const d = await latestFor(ctx, http, input)
          if (d.kind === 'none') throw new Error(d.reason)
          const { info } = d
          if (info.state !== 'READY') throw new Error(`the latest deployment is ${info.state.toLowerCase()}, not ready, so it will not be built again`)
          if (!info.commit) throw new Error('the latest deployment records no commit, so the plan cannot be pinned to one')
          return deployPlan(ctx.settings, { deploymentId: info.id, commit: info.commit, branch })
        },
        async apply(ctx: CallContext<VercelSettings>, plan: Plan): Promise<Reading> {
          let sent = false
          try {
            const { deploymentId, commit, branch } = plan as Partial<DeployPlan>
            if (!deploymentId || !commit || !branch || !BRANCH.test(branch)) return failed('the plan names no deployment, so nothing was sent', ctx.now())
            const expected = deployPlan(ctx.settings, { deploymentId, commit, branch })
            if (plan.summary !== expected.summary || plan.reversible !== expected.reversible || JSON.stringify(plan.steps) !== JSON.stringify(expected.steps))
              return failed('the plan does not say what would be built, so nothing was sent', ctx.now())
            const s = await resolveAll(ctx)
            const current = await latest(http, s, ctx.settings.target, { branch })
            if (!current || current.id !== deploymentId || current.commit !== commit)
              return failed('the latest deployment has changed since the plan, so nothing was sent; make a new plan', ctx.now())
            if (current.state !== 'READY') return failed(`the deployment is ${current.state.toLowerCase()}, not ready, so nothing was sent`, ctx.now())
            const name = await projectName(http, s, deploymentId)
            // Vercel documents no "preview" value for target here: leaving it out means preview.
            const request = { name, deploymentId, ...(ctx.settings.target === 'production' ? { target: 'production' } : {}) }
            sent = true
            const body = await call(http, s, '/v13/deployments?forceNew=1', { method: 'POST', body: request })
            if (!isRecord(body)) throw new Error('shape')
            const id = str(body.id)
            const url = str(body.url)
            if (!id || !url) throw new Error('shape')
            return ok({ id, url: `https://${url}`, state: str(body.readyState) ?? 'QUEUED' }, ctx.now())
          } catch (e) {
            const why = explain(e, 'the Vercel answer did not have the expected shape')
            // Once the request has left, Vercel may be building, whatever the answer looked like.
            if (sent) return unknown(`${why}. The deploy request was sent, so check Vercel before trying again`, ctx.now())
            if (e instanceof Explained && /could not be reached/.test(e.message)) return unknown(why, ctx.now())
            return failed(why, ctx.now())
          }
        },
      },
    },
  })
}

// Vercel wants the project name beside the deployment to build again.
async function projectName(http: Http, s: Secrets, deploymentId: string): Promise<string> {
  const body = await call(http, s, `/v13/deployments/${encodeURIComponent(deploymentId)}`, { method: 'GET' })
  const name = isRecord(body) ? str(body.name) : undefined
  if (!name) throw new Error('shape')
  return name
}
