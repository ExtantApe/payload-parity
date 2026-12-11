import {
  defineProvider,
  isSecretRef,
  ok,
  redact,
  unknown,
  type Provider,
  type Reading,
  type SecretRef,
  type SettingsSchema,
} from '@extantape/parity-provider-kit'

export interface PostgresSettings {
  /** A secret reference such as `env:DEV_DB`. */
  connection: SecretRef
}

export interface PgClient {
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }>
  end(): Promise<void>
}

export type PgConnect = (connectionString: string, signal: AbortSignal) => Promise<PgClient>

export interface PostgresOptions {
  /** The caller supplies a driver. */
  connect?: PgConnect
  /** How long connect and all three statements may take, in milliseconds. Defaults to 10 seconds. */
  timeoutMs?: number
}

interface PostgresStatus {
  reachable: true
  serverVersion: string
  latencyMs: number
}

const settingsSchema: SettingsSchema<PostgresSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (!isSecretRef(o.connection)) throw new Error('connection must be a secret reference such as env:DEV_DB')
    return { connection: o.connection }
  },
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])
const TLS_MODES = new Set(['require', 'verify-ca', 'verify-full'])
const SERVER_VERSION = /^\d+(\.\d+)*(beta\d+|rc\d+|devel)?( \([\x20-\x7e]*\))?$/

function connectionRefusal(url: URL): string | undefined {
  // Some drivers let query parameters override the authority in the URL.
  const params = url.searchParams
  if (params.has('host') || params.has('hostaddr') || params.has('service')) return 'The connection string is invalid.'
  if (!url.hostname) return 'The connection has no host.'
  if (LOCAL.has(url.hostname.toLowerCase())) return undefined

  const modes = params.getAll('sslmode')
  const flags = params.getAll('ssl')
  if (
    modes.length > 1 || flags.length > 1 ||
    modes.some((mode) => !TLS_MODES.has(mode)) || flags.some((flag) => flag !== 'true') ||
    modes.length + flags.length === 0
  ) return 'The connection does not require TLS.'
}

function connectionSecrets(connection: string, url: URL): Set<string> {
  const secrets = new Set<string>()
  const add = (part: string) => {
    secrets.add(part)
    secrets.add(part.toLowerCase())
    secrets.add(part.toUpperCase())
  }
  add(connection)
  for (const part of [
    url.username, url.password, url.hostname, url.hostname.replace(/^\[|\]$/g, ''), url.pathname.slice(1),
    ...['user', 'password', 'database', 'dbname'].flatMap((key) => url.searchParams.getAll(key)),
  ]) {
    add(part)
    try {
      add(decodeURIComponent(part))
    } catch {
      // Keep the encoded text even if it cannot be decoded.
    }
  }
  return secrets
}

class Deadline extends Error {}

function driverReason(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  if (code === '28P01' || code === '28000') return 'Database authentication failed.'
  if (code === 'ECONNREFUSED') return 'The database refused the connection.'
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'The database connection timed out.'
  return 'The database status could not be read.'
}

async function probe(connect: PgConnect, connection: string, timeoutMs: number): Promise<{ version: unknown; latencyMs: number }> {
  const controller = new AbortController()
  const { signal } = controller
  const started = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let client: PgClient | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Deadline()
      controller.abort(error)
      reject(error)
    }, timeoutMs)
  })

  const read = async () => {
    const connected = await connect(connection, signal)
    if (signal.aborted) {
      await connected.end()
      signal.throwIfAborted()
    }
    client = connected
    await client.query('select 1')
    signal.throwIfAborted()
    const version = await client.query('show server_version')
    signal.throwIfAborted()
    await client.query("select current_setting('transaction_read_only')")
    return { version: version.rows[0]?.server_version, latencyMs: performance.now() - started }
  }

  const close = async () => {
    if (client) await Promise.race([client.end(), deadline])
  }

  try {
    let result
    try {
      result = await Promise.race([read(), deadline])
    } catch (error) {
      await close().catch(() => {})
      throw error
    }
    await close()
    return result
  } finally {
    clearTimeout(timer)
  }
}

export function createPostgresProvider(options: PostgresOptions = {}): Provider<PostgresSettings> {
  const { connect, timeoutMs = 10_000 } = options
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
    throw new RangeError('timeoutMs must be an integer from 1 to 2147483647.')

  return defineProvider<PostgresSettings>({
    name: 'postgres',
    kind: 'database',
    settings: settingsSchema,
    can: {
      async status(ctx): Promise<Reading<PostgresStatus>> {
        if (!connect) return unknown('No Postgres driver was supplied.', ctx.now())

        let connection: string
        try {
          connection = await ctx.secrets.resolve(ctx.settings.connection)
        } catch {
          return unknown('The database connection secret could not be read.', ctx.now())
        }

        const refuse = (reason: string, secrets: Iterable<string> = [connection]) => unknown(redact(reason, secrets), ctx.now())
        const authority = /^postgres(?:ql)?:\/\/([^/?#]*)/i.exec(connection)?.[1]
        if (authority === undefined) return refuse('The connection must use postgres:// or postgresql://.')
        if (/,|@[^@]*@/.test(authority)) return refuse('The connection string is invalid.')
        let url: URL
        try {
          url = new URL(connection)
        } catch {
          return refuse('The connection string is invalid.')
        }

        const secrets = connectionSecrets(connection, url)
        const refusal = connectionRefusal(url)
        if (refusal) return refuse(refusal, secrets)

        try {
          const { version, latencyMs } = await probe(connect, connection, timeoutMs)
          const serverVersion = typeof version === 'string' ? version.trim() : ''
          if (serverVersion.length > 40 || !SERVER_VERSION.test(serverVersion) || secrets.has(serverVersion.toLowerCase()))
            return refuse('The database did not report a usable server version.', secrets)
          return ok({ reachable: true, serverVersion, latencyMs }, ctx.now())
        } catch (error) {
          const reason = error instanceof Deadline
            ? `The database did not answer within ${timeoutMs / 1000} seconds.`
            : driverReason(error)
          return refuse(reason, secrets)
        }
      },
    },
  })
}
