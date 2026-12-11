import {
  check,
  defineProvider,
  failed,
  isSecretRef,
  ok,
  redact,
  unknown,
  type Provider,
  type Reading,
  type SecretRef,
  type SettingsSchema,
} from '@extantape/parity-provider-kit'

export interface AtlasSettings {
  groupId: SecretRef
  clusterName: SecretRef
  /** A reference to an Atlas service account OAuth bearer token. */
  token: SecretRef
}

export interface FetchInit {
  method: 'GET'
  headers: Record<string, string>
  redirect: 'error'
  signal: AbortSignal
}

/** The small part of `fetch` this provider uses. The global `fetch` fits. */
export type FetchLike = (url: string, init: FetchInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface AtlasOptions {
  /** Defaults to the global `fetch`. Tests pass a recorded one. */
  fetch?: FetchLike
  /** How long one request may take, in milliseconds. Defaults to 30 seconds. */
  timeoutMs?: number
}

interface AtlasStatus {
  state: string
  paused: boolean
  mongoVersion: string
}

export const ATLAS_ACCEPT = 'application/vnd.atlas.2025-03-12+json'
const API = 'https://cloud.mongodb.com/api/atlas/v2'
const GROUP_ID = /^[0-9a-f]{24}$/
const CLUSTER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const STATE = /^[A-Z_]{1,30}$/
const MONGO_VERSION = /^\d{1,4}(\.\d{1,4}){1,2}$/

const reasons = {
  settings: 'The Atlas settings secrets could not be read.',
  group: 'The Atlas group ID is invalid.',
  cluster: 'The Atlas cluster name is invalid.',
  collision: 'The cluster name or id is too short to report safely.',
  token: 'Atlas refused the token.',
  missing: 'Atlas has no such cluster.',
  throttled: 'Atlas asked us to slow down.',
  answered: 'Atlas answered ',
  unusable: 'Atlas did not report a usable cluster status.',
  deleting: 'The Atlas cluster is deleting.',
  paused: 'The Atlas cluster is paused.',
  CREATING: 'The Atlas cluster is creating.',
  UPDATING: 'The Atlas cluster is updating.',
  REPAIRING: 'The Atlas cluster is repairing.',
  unrecognized: 'Atlas reported an unrecognized cluster state.',
  timeout: 'The Atlas request timed out.',
  unreadable: 'The Atlas cluster status could not be read.',
}

const protectedText = [
  ...Object.values(reasons),
  'state', 'reason', 'value', 'readAt', 'paused', 'mongoVersion',
  'ok', 'check', 'failed', 'unknown',
  'IDLE', 'CREATING', 'UPDATING', 'REPAIRING', 'DELETING',
  ...'0123456789-:.TZ',
  'dev',
].map((text) => text.toLowerCase())

class StatusRead {
  collision?: Reading<never>
}

const settingsSchema: SettingsSchema<AtlasSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (!isSecretRef(o.groupId)) throw new Error('groupId must be a secret reference such as env:DEV_ATLAS_GROUP')
    if (!isSecretRef(o.clusterName)) throw new Error('clusterName must be a secret reference such as env:DEV_ATLAS_CLUSTER')
    if (!isSecretRef(o.token)) throw new Error('token must be a secret reference such as env:DEV_ATLAS_TOKEN')
    return { groupId: o.groupId, clusterName: o.clusterName, token: o.token }
  },
}

function refusal(status: number): string {
  if (status === 401 || status === 403) return reasons.token
  if (status === 404) return reasons.missing
  if (status === 429) return reasons.throttled
  return `${reasons.answered}${status}.`
}

function toStatus(body: unknown): AtlasStatus | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const { stateName, paused, mongoVersion } = body as Record<string, unknown>
  if (typeof stateName !== 'string' || !STATE.test(stateName) ||
    typeof paused !== 'boolean' || typeof mongoVersion !== 'string' || !MONGO_VERSION.test(mongoVersion))
    return undefined
  return { state: stateName, paused, mongoVersion }
}

export function createMongoDbAtlasProvider(options: AtlasOptions = {}): Provider<AtlasSettings> {
  const fetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const timeoutMs = options.timeoutMs ?? 30_000

  const provider = defineProvider<AtlasSettings>({
    name: 'mongodb-atlas',
    kind: 'database',
    settings: settingsSchema,
    can: {
      async status(ctx, input: unknown): Promise<Reading<AtlasStatus>> {
        const secrets: string[] = []
        const resolve = async (ref: SecretRef): Promise<string> => {
          const value = await ctx.secrets.resolve(ref)
          secrets.push(value)
          return value
        }
        const safe = (text: string): string => redact(text, secrets)
        const refuse = (reason: string) => unknown(safe(reason), ctx.now())

        let groupId: string
        let clusterName: string
        let token: string
        try {
          groupId = await resolve(ctx.settings.groupId)
          clusterName = await resolve(ctx.settings.clusterName)
          token = await resolve(ctx.settings.token)
        } catch {
          return refuse(reasons.settings)
        }
        if (secrets.map((secret) => secret.toLowerCase()).some((secret) => protectedText.some((text) => text.includes(secret)))) {
          const reading = unknown(reasons.collision, ctx.now())
          if (input instanceof StatusRead) input.collision = reading
          return reading
        }
        if (!GROUP_ID.test(groupId)) return refuse(reasons.group)
        if (!CLUSTER_NAME.test(clusterName)) return refuse(reasons.cluster)
        if (/[\r\n]/.test(token)) return refuse(reasons.unreadable)

        const controller = new AbortController()
        const { signal } = controller
        let timer: ReturnType<typeof setTimeout> | undefined
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(signal.reason)
          }, timeoutMs)
        })
        const read = async (): Promise<Reading<AtlasStatus>> => {
          const response = await fetch(`${API}/groups/${groupId}/clusters/${clusterName}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}`, Accept: ATLAS_ACCEPT },
            redirect: 'error',
            signal,
          })
          signal.throwIfAborted()
          if (!response.ok) return refuse(refusal(response.status))
          const value = toStatus(await response.json())
          signal.throwIfAborted()
          if (!value) return refuse(reasons.unusable)
          if (value.state === 'DELETING') return failed(safe(reasons.deleting), ctx.now())
          if (safe(value.state) !== value.state || safe(value.mongoVersion) !== value.mongoVersion)
            return refuse(reasons.unusable)
          if (value.paused) return check(safe(reasons.paused), value, ctx.now())

          switch (value.state) {
            case 'IDLE':
              return ok(value, ctx.now())
            case 'CREATING':
            case 'UPDATING':
            case 'REPAIRING':
              return check(safe(reasons[value.state]), value, ctx.now())
            default:
              return refuse(reasons.unrecognized)
          }
        }
        try {
          return await Promise.race([read(), deadline])
        } catch {
          return refuse(signal.aborted ? reasons.timeout : reasons.unreadable)
        } finally {
          clearTimeout(timer)
        }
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
          if (capability !== 'status') return loaded.read(capability, input)
          const request = new StatusRead()
          const reading = await loaded.read(capability, request)
          // The kit can scrub even the keys and timestamp of this fixed refusal.
          return request.collision ?? reading
        },
      }
    },
  }
}
