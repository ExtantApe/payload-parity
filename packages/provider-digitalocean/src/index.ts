import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import {
  check, defineProvider, failed, isPlan, isSecretRef, ok, ProviderCallError, unknown,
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
  forceBuild: 'force_build',
} as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const COMMIT = /^[0-9a-f]{7,64}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const reasons = {
  settings: 'The DigitalOcean settings secrets could not be read.',
  appId: 'The DigitalOcean app id is invalid.',
  collision: 'The app id or token is too short to report safely.',
  invalidToken: 'The DigitalOcean token contains a line break.',
  token: 'DigitalOcean refused the token.',
  missing: 'DigitalOcean has no such app.',
  throttled: 'DigitalOcean asked us to slow down.',
  answered: 'DigitalOcean answered',
  reached: 'DigitalOcean could not be reached.',
  unreadable: 'The DigitalOcean answer could not be read.',
  shape: 'DigitalOcean did not report a usable deployment.',
  commit: 'The deployment has no usable commit recorded.',
  progress: 'A deployment is in progress.',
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
  planChanged: 'the plan does not say what would be built, so nothing was sent',
  sent: 'The deploy request was sent, so check DigitalOcean before trying again.',
}

const phases = {
  ACTIVE: 'ok', PENDING_BUILD: 'check', BUILDING: 'check', PENDING_DEPLOY: 'check',
  DEPLOYING: 'check', ERROR: 'failed', CANCELED: 'failed',
} as const

class Explained extends Error {}
class Collision extends Explained {}
class Call {
  collision?: Reading
  readonly input: unknown

  constructor(input: unknown) {
    this.input = input
  }
}
const applyCall = Symbol('applyCall')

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
  const secrets: string[] = []
  const resolve = async (ref: SecretRef) => {
    const value = await ctx.secrets.resolve(ref)
    secrets.push(value)
    if (protectedText.some((text) => containsSecret(text, [value]))) throw new Collision(reasons.collision)
    return value
  }
  let appId: string
  let token: string
  try {
    appId = await resolve(ctx.settings.appId)
    token = await resolve(ctx.settings.token)
  } catch (error) {
    if (error instanceof Collision) throw error
    throw new Explained(reasons.settings)
  }
  if (appId.length !== 36 || !UUID.test(appId)) throw new Explained(reasons.appId)
  if (/[\r\n]/.test(token)) throw new Explained(reasons.invalidToken)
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

function deploymentReading(body: unknown, s: Secrets, capability: 'status' | 'lastDeploy', now: Date): Reading {
  const raw = first(record(body)[fields.deployments])
  const phase = raw[fields.phase]
  const created = raw[fields.createdAt]
  if (typeof phase !== 'string' || !matches(created, TIMESTAMP) || Number.isNaN(Date.parse(created)))
    return unknown(reasons.shape, now)
  if (!Object.hasOwn(phases, phase)) return unknown(reasons.unrecognized, now)

  const state = phases[phase as keyof typeof phases]
  if (state === 'failed') return failed(`${reasons.ended} ${phase.toLowerCase()}.`, now)
  const commit = first(raw[fields.services])[fields.commit]
  if (capability === 'status') {
    if (!matches(commit, COMMIT) || containsSecret(commit, s.secrets)) return unknown(reasons.commit, now)
    return state === 'ok' ? ok({ commit }, now) : check(reasons.progress, { commit }, now)
  }
  const id = raw[fields.id]
  const at = new Date(created).toISOString()
  if (containsSecret(at, s.secrets)) return unknown(reasons.shape, now)
  const value = {
    at, state: phase.toLowerCase(),
    ...(matches(id, UUID) && !containsSecret(id, s.secrets) ? { id } : {}),
  }
  return state === 'ok' ? ok(value, now) : check(reasons.progress, value, now)
}

function deployPlan(settings: DigitalOceanSettings): Plan {
  return {
    kind: 'plan', action: 'deploy', summary: `${reasons.planSummary} ${settings.appId}.`,
    steps: [reasons.planStep], reversible: false,
  }
}

function reportError(ctx: Context, error: unknown, fallback: string, call?: Call, write = false): Reading {
  const reading = (write ? failed : unknown)(reason(error, fallback), ctx.now())
  // The kit can scrub the fixed collision refusal, including its keys.
  if (call && error instanceof Collision) call.collision = reading
  return reading
}

export function createDigitalOceanProvider(options: DigitalOceanOptions = {}): Provider<DigitalOceanSettings> {
  const fetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const lookup: LookupLike = options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true }))
  const timeoutMs = options.timeoutMs ?? 30_000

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
        sent?.()
        response = await fetch(API + path, init)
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

  const readDeployment = (capability: 'status' | 'lastDeploy') => async (ctx: Context, input: unknown) => {
    try {
      const s = await resolveAll(ctx)
      const body = await request(s, `${appPath(s)}/deployments?per_page=1`, 'GET')
      return deploymentReading(body, s, capability, ctx.now())
    } catch (error) {
      return reportError(ctx, error, reasons.shape, input instanceof Call ? input : undefined)
    }
  }

  const provider = defineProvider<DigitalOceanSettings>({
    name: 'digitalocean',
    kind: 'host',
    settings: settingsSchema,
    can: {
      status: readDeployment('status'),
      lastDeploy: readDeployment('lastDeploy'),

      async health(ctx, input: unknown): Promise<Reading> {
        const call = input instanceof Call ? input : undefined
        try {
          const s = await resolveAll(ctx)
          const path = record(call ? call.input : input).path ?? ''
          if (typeof path !== 'string' || !isPlainPath(path)) throw new Explained(reasons.path)
          const body = await request(s, appPath(s), 'GET')
          const base = record(record(body)[fields.app])[fields.liveUrl]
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
          return reportError(ctx, error, reasons.healthUnavailable, call)
        }
      },

      deploy: {
        async plan(ctx, input): Promise<Plan> {
          try {
            const s = await resolveAll(ctx)
            const plan = deployPlan(ctx.settings)
            if (containsSecret(plan.summary, s.secrets)) throw new Collision(reasons.collision)
            return plan
          } catch (error) {
            if (input instanceof Call && error instanceof Collision) input.collision = failed(reasons.collision, ctx.now())
            throw error
          }
        },

        async apply(ctx, plan: Plan & { [applyCall]?: Call }): Promise<Reading> {
          let sent = false
          try {
            const s = await resolveAll(ctx)
            const expected = deployPlan(ctx.settings)
            if (containsSecret(expected.summary, s.secrets)) throw new Collision(reasons.collision)
            if (plan.kind !== expected.kind || plan.action !== expected.action || plan.summary !== expected.summary ||
                plan.reversible !== expected.reversible || JSON.stringify(plan.steps) !== JSON.stringify(expected.steps))
              return failed(reasons.planChanged, ctx.now())

            const body = await request(s, `${appPath(s)}/deployments`, 'POST', () => { sent = true })
            const deployment = record(record(body)[fields.deployment])
            const id = deployment[fields.id]
            const phase = deployment[fields.phase]
            if (!matches(id, UUID) || typeof phase !== 'string' || !Object.hasOwn(phases, phase))
              throw new Explained(reasons.shape)
            return ok({ ...(containsSecret(id, s.secrets) ? {} : { id }), state: phase }, ctx.now())
          } catch (error) {
            if (sent) return unknown(`${reason(error, reasons.unreadable)} ${reasons.sent}`, ctx.now())
            return reportError(ctx, error, reasons.unreadable, plan[applyCall], true)
          }
        },
      },
    },
  })

  return {
    ...provider,
    load(rawSettings, sources) {
      const loaded = provider.load(rawSettings, sources)
      return {
        ...loaded,
        async read(capability, input) {
          const call = new Call(input)
          const reading = await loaded.read(capability, call)
          return call.collision ?? reading
        },
        async plan(capability, input) {
          const call = new Call(input)
          try {
            return await loaded.plan(capability, call)
          } catch (error) {
            if (call.collision) throw new ProviderCallError(provider.name, capability, reasons.collision)
            throw error
          }
        },
        async apply(capability, plan, options) {
          if (capability !== 'deploy' || options?.dryRun !== false || !isPlan(plan))
            return loaded.apply(capability, plan, options)
          const call = new Call(undefined)
          const result = await loaded.apply(capability, { ...plan, [applyCall]: call }, options)
          return call.collision ? { ...result, result: call.collision } : result
        },
      }
    },
  }
}
