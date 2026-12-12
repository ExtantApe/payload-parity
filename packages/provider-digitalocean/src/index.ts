import { createHash, createHmac, randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import {
  check, defineProvider, failed, isSecretRef, ok, unknown,
  type CallContext, type Plan, type Provider, type Reading, type SecretRef, type SettingsSchema,
} from '@extantape/parity-provider-kit'

export interface DigitalOceanSettings {
  appId: SecretRef
  token: SecretRef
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

export interface DigitalOceanOptions {
  /** Defaults to the global `fetch`. Tests pass a recorded one. */
  fetch?: FetchLike
  /** Resolves a health host name before the request. Defaults to the system's lookup. Tests pass a made-up one. */
  lookup?: LookupLike
  /** How long one request may take, in milliseconds. Defaults to 30 seconds. */
  timeoutMs?: number
}

const API = 'https://api.digitalocean.com'

// App Platform wire fields. The creation time is the deploy time.
const fields = {
  deployments: 'deployments', deployment: 'deployment', phase: 'phase', createdAt: 'created_at',
  services: 'services', commit: 'source_commit_hash', id: 'id', app: 'app', liveUrl: 'live_url',
  activeDeployment: 'active_deployment', staticSites: 'static_sites', workers: 'workers',
  forceBuild: 'force_build',
} as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const COMMIT = /^[0-9a-f]{7,64}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const reasons = {
  settings: 'The DigitalOcean settings secrets could not be read.',
  appId: 'The DigitalOcean app id is invalid.',
  collision: 'The app id or token is too short to report safely.',
  token: 'DigitalOcean refused the token.',
  missing: 'DigitalOcean has no such app.',
  throttled: 'DigitalOcean asked us to slow down.',
  answered: 'DigitalOcean answered',
  reached: 'DigitalOcean could not be reached.',
  unreadable: 'The DigitalOcean answer could not be read.',
  shape: 'DigitalOcean did not report a usable deployment.',
  commit: 'The deployment has no usable commit recorded.',
  progress: 'A deployment is in progress.',
  previousLive: 'The latest deployment failed; the previous one is still live.',
  input: 'This provider reads the whole app and takes no input.',
  ended: 'The latest deployment ended as',
  unrecognized: 'DigitalOcean reported an unrecognized deployment phase.',
  timeout: 'The DigitalOcean request timed out.',
  https: 'The health address is not an https address.',
  credentials: 'the health address must not hold a user name or password',
  lookup: 'the health address could not be looked up',
  path: 'the health path must start with a slash and be a plain path',
  query: 'the health address has a query or fragment, so no path can be added',
  liveUrl: 'DigitalOcean did not report a usable live URL.',
  healthAnswer: 'the health address answered',
  healthTimeout: 'The health check timed out.',
  healthUnavailable: 'the health address did not answer',
  healthRedirect: ', a redirect, which is not followed',
  planSummary: 'Redeploy the latest source of app named by',
  planStep: 'Ask DigitalOcean to force a build of the latest source.',
  planChanged: 'The deploy plan could not be verified.',
  appChanged: 'The app has changed since planning.',
  deploymentChanged: 'The latest deployment has changed since planning.',
  deployInProgress: 'The latest deployment is still in progress.',
  sent: 'The deploy request was sent, so check DigitalOcean before trying again.',
}

const phases = {
  ACTIVE: 'ok', PENDING_BUILD: 'check', BUILDING: 'check', PENDING_DEPLOY: 'check',
  DEPLOYING: 'check', ERROR: 'failed', CANCELED: 'failed',
} as const

class Explained extends Error {}
class Collision extends Explained {}

const settingsSchema: SettingsSchema<DigitalOceanSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (!isSecretRef(o.appId)) throw new Error('appId must be a secret reference such as env:DEV_DO_APP')
    if (!isSecretRef(o.token)) throw new Error('token must be a secret reference such as env:DEV_DO_TOKEN')
    return { appId: o.appId, token: o.token }
  },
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
    throw new Explained(reasons.lookup)
  }
  if (!Array.isArray(found) || found.length === 0) throw new Explained(reasons.lookup)
  // An answer that is not an address is refused too.
  if (found.some((a) => typeof a?.address !== 'string' || isIP(a.address) === 0 || isLocalAddress(a.address))) throw new Explained(NOT_CHECKED)
}

function parseHttps(text: string): URL {
  const url = new URL(text)
  if (url.protocol !== 'https:') throw new Explained(reasons.https)
  if (url.username || url.password) throw new Explained(reasons.credentials)
  if (isLocalHost(url.hostname)) throw new Explained(NOT_CHECKED)
  return url
}

function isPlainPath(path: string): boolean {
  if (path === '') return true
  if (path.length > 2048 || !path.startsWith('/') || /[\s#\\]/.test(path)) return false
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
  if (!isPlainPath(path)) throw new Explained(reasons.path)
  const root = parseHttps(base)
  if (path === '') return root.href
  if (root.search || root.hash) throw new Explained(reasons.query)
  const full = parseHttps(root.href.replace(/\/+$/, '') + path)
  if (full.origin !== root.origin) throw new Explained(reasons.path)
  return full.href
}

const protectedText = [
  ...Object.values(reasons), NOT_CHECKED,
  ...Object.keys(phases), ...Object.values(phases),
  'unknown', 'state', 'reason', 'value', 'readAt', 'commit', 'at', 'id', 'up', 'statusCode', 'ms',
  'kind', 'plan', 'action', 'deploy', 'summary', 'steps', 'reversible', 'dryRun', 'result',
  'appFingerprint', 'deploymentId', 'phase', 'proof',
  'Provider "digitalocean" could not run "deploy": ',
  ...Array.from({ length: 500 }, (_, index) => index + 100).flatMap((status) => [
    `${reasons.answered} ${status}.`,
    `${reasons.healthAnswer} ${status}${status >= 300 && status < 400 ? reasons.healthRedirect : ''}`,
  ]),
  ...[reasons.token, reasons.missing, reasons.throttled, reasons.reached, reasons.timeout, reasons.unreadable, reasons.shape]
    .map((text) => `${text} ${reasons.sent}`),
].map((value) => value.toLowerCase())

const containsSecret = (text: string, secrets: string[]): boolean =>
  secrets.some((secret) => text.toLowerCase().includes(secret.toLowerCase()))

type Context = CallContext<DigitalOceanSettings>

async function resolveAll(ctx: Context) {
  let appId: string
  let token: string
  try {
    appId = await ctx.secrets.resolve(ctx.settings.appId)
    token = await ctx.secrets.resolve(ctx.settings.token)
  } catch {
    throw new Explained(reasons.settings)
  }
  if (token.length === 0 || /[^\x21-\x7e]/.test(token)) throw new Explained(reasons.unreadable)
  const secrets = [appId, token]
  if (protectedText.some((text) => containsSecret(text, secrets))) throw new Collision(reasons.collision)
  if (appId.length !== 36 || !UUID.test(appId)) throw new Explained(reasons.appId)
  return { appId, token, secrets }
}

type Secrets = Awaited<ReturnType<typeof resolveAll>>
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const first = (value: unknown): Record<string, unknown> => record(Array.isArray(value) ? value[0] : undefined)
const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && !/[\r\n]/.test(value) && pattern.test(value)
const appPath = (s: Secrets) => `/v2/apps/${s.appId}`
const reason = (error: unknown, fallback: string) => error instanceof Explained ? error.message : fallback

function refusal(status: number): string {
  if (status === 401 || status === 403) return reasons.token
  if (status === 404) return reasons.missing
  if (status === 429) return reasons.throttled
  return `${reasons.answered} ${status}.`
}

async function withinDeadline<T>(timeoutMs: number, timeoutReason: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Explained(timeoutReason))
      controller.abort()
    }, timeoutMs)
  })
  try {
    return await Promise.race([work(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}

function httpStatus(status: number): number {
  if (!Number.isInteger(status) || status < 100 || status > 599) throw new Explained(reasons.unreadable)
  return status
}

function deploymentTime(deployment: Record<string, unknown>): string | undefined {
  const created = deployment[fields.createdAt]
  if (matches(created, TIMESTAMP) && !Number.isNaN(Date.parse(created))) return new Date(created).toISOString()
}

function deploymentCommit(deployment: Record<string, unknown>): unknown {
  for (const field of [fields.services, fields.staticSites, fields.workers]) {
    const components = deployment[field]
    if (!Array.isArray(components)) continue
    for (const component of components) {
      const commit = record(component)[fields.commit]
      if (commit != null && commit !== '') return commit
    }
  }
}

function deploymentPhase(deployment: Record<string, unknown>): keyof typeof phases | undefined {
  const phase = deployment[fields.phase]
  if (typeof phase === 'string' && Object.hasOwn(phases, phase)) return phase as keyof typeof phases
}

function deploymentReading(
  latest: Record<string, unknown>,
  active: unknown,
  s: Secrets,
  capability: 'status' | 'lastDeploy',
  now: Date,
): Reading {
  if (typeof latest[fields.phase] !== 'string') return unknown(reasons.shape, now)
  const latestAt = deploymentTime(latest)
  if (capability === 'lastDeploy' && !latestAt) return unknown(reasons.shape, now)
  const phase = deploymentPhase(latest)
  if (!phase) return unknown(reasons.unrecognized, now)

  const state = phases[phase]
  const live = active == null ? latest : record(active)
  const commit = deploymentCommit(live)
  const at = capability === 'status' ? deploymentTime(live) : latestAt
  const validCommit = matches(commit, COMMIT) && !containsSecret(commit, s.secrets)
  const validTime = at !== undefined && !containsSecret(at, s.secrets)
  const previousLive = capability === 'status' && phase === 'ERROR' && active != null &&
    (live[fields.phase] === undefined || deploymentPhase(live) === 'ACTIVE') && validCommit && validTime
  if (state === 'failed' && !previousLive) return failed(`${reasons.ended} ${phase.toLowerCase()}.`, now)
  if (!validTime) return unknown(reasons.shape, now)
  if (capability === 'status') {
    if (!validCommit) return unknown(reasons.commit, now)
    const value = { commit, at }
    if (previousLive) return check(reasons.previousLive, value, now)
    return state === 'ok' ? ok(value, now) : check(reasons.progress, value, now)
  }
  const id = latest[fields.id]
  const value = {
    at, state: phase.toLowerCase(),
    ...(matches(id, UUID) && !containsSecret(id, s.secrets) ? { id } : {}),
  }
  return state === 'ok' ? ok(value, now) : check(reasons.progress, value, now)
}

interface DeployPin {
  appFingerprint: string
  deploymentId: string
  commit: string
  phase: keyof typeof phases
}

function deployPlan(settings: DigitalOceanSettings, pin: DeployPin): Plan & DeployPin {
  return {
    kind: 'plan', action: 'deploy', summary: `${reasons.planSummary} ${settings.appId}.`,
    steps: [
      `Verify app ${pin.appFingerprint} and latest deployment ${pin.deploymentId} (commit ${pin.commit}, phase ${pin.phase}).`,
      reasons.planStep,
    ],
    reversible: false,
    ...pin,
  }
}

export function createDigitalOceanProvider(options: DigitalOceanOptions = {}): Provider<DigitalOceanSettings> {
  const fetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const lookup: LookupLike = options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true }))
  const timeoutMs = options.timeoutMs ?? 30_000
  // The kit copies plans as JSON. Authenticate their contents so a copied plan still works.
  const planKey = randomBytes(32)
  const signPlan = (plan: Plan & DeployPin) =>
    createHmac('sha256', planKey).update(JSON.stringify(plan)).digest('hex')

  const request = (s: Secrets, path: string, method: 'GET' | 'POST', sent?: () => void) =>
    withinDeadline(timeoutMs, reasons.timeout, async (signal) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${s.token}` }
      const init: FetchInit = { method, headers, redirect: 'error', signal }
      if (method === 'POST') {
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify({ [fields.forceBuild]: true })
      }
      let response
      try {
        const pending = fetch(API + path, init)
        try {
          response = await pending
        } finally {
          if (!signal.aborted) sent?.()
        }
      } catch {
        throw new Explained(reasons.reached)
      }
      signal.throwIfAborted()
      if (!response.ok) throw new Explained(refusal(httpStatus(response.status)))
      try {
        return await response.json()
      } catch {
        throw new Explained(reasons.unreadable)
      }
    })

  const getApp = async (s: Secrets) =>
    record(record(await request(s, appPath(s), 'GET'))[fields.app])

  const getLatest = async (s: Secrets) =>
    first(record(await request(s, `${appPath(s)}/deployments?per_page=1`, 'GET'))[fields.deployments])

  const currentDeployment = async (s: Secrets) => {
    const app = await getApp(s)
    if (Object.keys(app).length === 0 || (app[fields.id] !== undefined && app[fields.id] !== s.appId))
      throw new Explained(reasons.shape)
    const latest = await getLatest(s)
    return {
      appFingerprint: createHash('sha256').update(s.appId).digest('hex').slice(0, 12),
      deploymentId: latest[fields.id], commit: deploymentCommit(latest), phase: deploymentPhase(latest),
    }
  }

  const readDeployment = (capability: 'status' | 'lastDeploy') => async (ctx: Context, input: unknown) => {
    try {
      const s = await resolveAll(ctx)
      if (capability === 'status' && Object.hasOwn(record(input), 'branch'))
        return unknown(reasons.input, ctx.now())
      const latest = await getLatest(s)
      const active = capability === 'status' ? (await getApp(s))[fields.activeDeployment] : undefined
      return deploymentReading(latest, active, s, capability, ctx.now())
    } catch (error) {
      if (error instanceof Collision) throw error
      return unknown(reason(error, reasons.shape), ctx.now())
    }
  }

  return defineProvider<DigitalOceanSettings>({
    name: 'digitalocean',
    kind: 'host',
    settings: settingsSchema,
    can: {
      status: readDeployment('status'),
      lastDeploy: readDeployment('lastDeploy'),

      async health(ctx, input: unknown): Promise<Reading> {
        try {
          const s = await resolveAll(ctx)
          const args = record(input)
          if (Object.hasOwn(args, 'url')) return unknown(reasons.input, ctx.now())
          const path = args.path ?? ''
          if (typeof path !== 'string' || !isPlainPath(path)) throw new Explained(reasons.path)
          const base = (await getApp(s))[fields.liveUrl]
          if (typeof base !== 'string' || base.length > 8192 || containsSecret(base, s.secrets))
            throw new Explained(reasons.liveUrl)
          let url: string
          try {
            url = healthAddress(base, path)
            if (containsSecret(url, s.secrets) || containsSecret(decodeURIComponent(url), s.secrets))
              throw new Explained(reasons.liveUrl)
          } catch (error) {
            throw new Explained(reason(error, reasons.https))
          }
          const started = ctx.now().getTime()
          const response = await withinDeadline(timeoutMs, reasons.healthTimeout, async (signal) => {
            await checkResolved(lookup, url)
            signal.throwIfAborted()
            return fetch(url, { method: 'GET', headers: {}, redirect: 'manual', signal })
          })
          const status = httpStatus(response.status)
          const ms = Math.max(0, ctx.now().getTime() - started)
          if (response.ok) return ok({ up: true, statusCode: status, ms }, ctx.now())
          const redirected = status >= 300 && status < 400
          return failed(`${reasons.healthAnswer} ${status}${redirected ? reasons.healthRedirect : ''}`, ctx.now())
        } catch (error) {
          if (error instanceof Collision) throw error
          return unknown(reason(error, reasons.healthUnavailable), ctx.now())
        }
      },

      deploy: {
        async plan(ctx: Context): Promise<Plan> {
          const s = await resolveAll(ctx)
          const { appFingerprint, deploymentId, commit, phase } = await currentDeployment(s)
          if (!phase || !matches(deploymentId, UUID)) throw new Explained(reasons.shape)
          if (!matches(commit, COMMIT)) throw new Explained(reasons.commit)
          const plan = deployPlan(ctx.settings, { appFingerprint, deploymentId, commit, phase })
          const signed = { ...plan, proof: signPlan(plan) }
          if (containsSecret(JSON.stringify(signed), s.secrets)) throw new Collision(reasons.collision)
          return signed
        },

        async apply(ctx: Context, plan: Plan): Promise<Reading> {
          let sent = false
          try {
            const s = await resolveAll(ctx)
            const { appFingerprint, deploymentId, commit, phase, proof } =
              plan as Partial<DeployPin & { proof: string }>
            if (!matches(appFingerprint, /^[0-9a-f]{12}$/) || !matches(deploymentId, UUID) ||
                !matches(commit, COMMIT) || !phase || !Object.hasOwn(phases, phase))
              return failed(reasons.planChanged, ctx.now())
            const expected = deployPlan(ctx.settings, { appFingerprint, deploymentId, commit, phase })
            if (plan.kind !== expected.kind || plan.action !== expected.action || plan.summary !== expected.summary ||
                plan.reversible !== expected.reversible || JSON.stringify(plan.steps) !== JSON.stringify(expected.steps) ||
                proof !== signPlan(expected))
              return failed(reasons.planChanged, ctx.now())

            const current = await currentDeployment(s)
            if (current.appFingerprint !== appFingerprint) return failed(reasons.appChanged, ctx.now())
            if (current.deploymentId !== deploymentId) return failed(reasons.deploymentChanged, ctx.now())
            if (!current.phase) return failed(reasons.shape, ctx.now())
            if (phases[current.phase] === 'check') return failed(reasons.deployInProgress, ctx.now())
            if (current.commit !== commit) return failed(reasons.deploymentChanged, ctx.now())

            const body = await request(s, `${appPath(s)}/deployments`, 'POST', () => { sent = true })
            const deployment = record(record(body)[fields.deployment])
            const id = deployment[fields.id]
            const createdPhase = deploymentPhase(deployment)
            if (!matches(id, UUID) || !createdPhase)
              throw new Explained(reasons.shape)
            return ok({ ...(containsSecret(id, s.secrets) ? {} : { id }), state: createdPhase }, ctx.now())
          } catch (error) {
            if (sent) return unknown(`${reason(error, reasons.unreadable)} ${reasons.sent}`, ctx.now())
            if (error instanceof Collision) throw error
            return failed(reason(error, reasons.unreadable), ctx.now())
          }
        },
      },
    },
  })

}
