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
}

/** The small part of `fetch` this provider uses. The global `fetch` fits. */
export type FetchLike = (url: string, init: FetchInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface VercelOptions {
  /** Defaults to the global `fetch`. Tests pass a recorded one. */
  fetch?: FetchLike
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

async function call(fetchFn: FetchLike, s: Secrets, path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${s.token}` }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  let response
  try {
    const request: FetchInit = { method: init.method, headers }
    if (init.body !== undefined) request.body = JSON.stringify(init.body)
    response = await fetchFn(`${API}${withTeam(path, s)}`, request)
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

const latestPath = (s: Secrets, target: string): string =>
  `/v6/deployments?projectId=${encodeURIComponent(s.projectId)}&target=${target}&limit=1`

async function latest(fetchFn: FetchLike, s: Secrets, target: string): Promise<DeploymentInfo | undefined> {
  const body = await call(fetchFn, s, latestPath(s, target), { method: 'GET' })
  if (!isRecord(body) || !Array.isArray(body.deployments)) throw new Error('shape')
  return body.deployments[0] === undefined ? undefined : toDeployment(body.deployments[0])
}

function explain(e: unknown, wrongShape: string): string {
  if (e instanceof Explained || e instanceof SecretError) return e.message
  return wrongShape
}

type Latest = { kind: 'found'; info: DeploymentInfo } | { kind: 'none'; reason: string }

// Reads the latest deployment for the configured target.
async function latestFor(ctx: CallContext<VercelSettings>, fetchFn: FetchLike): Promise<Latest> {
  const s = await resolveAll(ctx)
  const info = await latest(fetchFn, s, ctx.settings.target)
  return info ? { kind: 'found', info } : { kind: 'none', reason: `Vercel has no ${ctx.settings.target} deployment for this project` }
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

export function createVercelProvider(options: VercelOptions = {}): Provider<VercelSettings> {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))

  return defineProvider<VercelSettings>({
    name: 'vercel',
    kind: 'host',
    settings: settingsSchema,
    can: {
      // The version and commit of the latest deployment, in the shape core reads (VersionInfo).
      async status(ctx): Promise<Reading> {
        try {
          const d = await latestFor(ctx, fetchFn)
          if (d.kind === 'none') return unknown(d.reason, ctx.now())
          const { info } = d
          const value = { version: info.version ?? 'unknown', commit: info.commit ?? 'unknown' }
          const byDeployment = byState(info, value, ctx)
          if (byDeployment.state !== 'ok') return byDeployment
          if (!info.version || !info.commit) return check(`the deployment has no ${info.version ? 'commit' : 'version'} recorded`, value, ctx.now())
          return byDeployment
        } catch (e) {
          return unknown(explain(e, 'the Vercel answer did not have the expected shape'), ctx.now())
        }
      },

      // When the latest deployment was made and how it ended (DeployInfo).
      async lastDeploy(ctx): Promise<Reading> {
        try {
          const d = await latestFor(ctx, fetchFn)
          if (d.kind === 'none') return unknown(d.reason, ctx.now())
          const { info } = d
          return byState(info, { at: info.deployedAt, state: info.state.toLowerCase(), id: info.id }, ctx)
        } catch (e) {
          return unknown(explain(e, 'the Vercel answer did not have the expected shape'), ctx.now())
        }
      },

      // Is the site answering? The address arrives as a secret reference in the input, or as a plain
      // http or https address. Sends no token to it. Gives HealthInfo.
      async health(ctx, input?: { url?: string; path?: string }): Promise<Reading> {
        let base: string
        try {
          if (!input?.url) return unknown('no health address was given', ctx.now())
          base = isSecretRef(input.url) ? await ctx.secrets.resolve(input.url) : input.url
        } catch (e) {
          return unknown(explain(e, 'the health address could not be read'), ctx.now())
        }
        const path = input?.path ?? ''
        if (path !== '' && (!path.startsWith('/') || /[\s#]/.test(path) || path.split('/').includes('..')))
          return unknown('the health path must start with a slash and be a plain path', ctx.now())
        const url = base.replace(/\/+$/, '') + path
        if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(url)) return unknown('the health address is not an http or https address', ctx.now())
        const started = ctx.now().getTime()
        let response
        try {
          response = await fetchFn(url, { method: 'GET', headers: {} })
        } catch {
          return unknown('the health address did not answer', ctx.now())
        }
        const ms = Math.max(0, ctx.now().getTime() - started)
        if (response.ok) return ok({ up: true, statusCode: response.status, ms }, ctx.now())
        return failed(`the health address answered ${response.status}`, ctx.now())
      },

      // Redeploys the latest deployment for the target. The plan says so, and nothing runs until apply.
      deploy: {
        async plan(ctx): Promise<Plan> {
          const target = ctx.settings.target
          return {
            kind: 'plan',
            action: 'deploy',
            summary: `Build the latest ${target} deployment of the project again on Vercel.`,
            steps: [
              `Look up the latest ${target} deployment of the project named by ${ctx.settings.projectId}`,
              `Ask Vercel to build that deployment again for ${target}`,
            ],
            reversible: false,
          }
        },
        async apply(ctx): Promise<Reading> {
          try {
            const s = await resolveAll(ctx)
            const earlier = await latest(fetchFn, s, ctx.settings.target)
            if (!earlier) return failed(`there is no earlier ${ctx.settings.target} deployment to build again`, ctx.now())
            const name = await projectName(fetchFn, s, earlier.id)
            const body = await call(fetchFn, s, '/v13/deployments?forceNew=1', {
              method: 'POST',
              body: { name, deploymentId: earlier.id, target: ctx.settings.target },
            })
            if (!isRecord(body)) throw new Error('shape')
            const id = str(body.id)
            const url = str(body.url)
            if (!id || !url) throw new Error('shape')
            return ok({ id, url: `https://${url}`, state: str(body.readyState) ?? 'QUEUED' }, ctx.now())
          } catch (e) {
            if (e instanceof Explained && /could not be reached/.test(e.message)) return unknown(e.message, ctx.now())
            return failed(explain(e, 'the Vercel answer did not have the expected shape'), ctx.now())
          }
        },
      },
    },
  })
}

// Vercel wants the project name beside the deployment to build again.
async function projectName(fetchFn: FetchLike, s: Secrets, deploymentId: string): Promise<string> {
  const body = await call(fetchFn, s, `/v13/deployments/${encodeURIComponent(deploymentId)}`, { method: 'GET' })
  const name = isRecord(body) ? str(body.name) : undefined
  if (!name) throw new Error('shape')
  return name
}
