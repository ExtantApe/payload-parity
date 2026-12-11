import { describe, expect, it, vi } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createPostgresProvider, type PgConnect, type PostgresOptions } from '../src/index.js'

const USER = 'madeup_user'
const PASSWORD = 'madeup_password'
const HOST = 'madeup-db.example.test'
const DATABASE = 'madeup_database'
const CONNECTION = `postgresql://${USER}:${PASSWORD}@${HOST}/${DATABASE}?sslmode=require`
const settings = { connection: 'env:DEV_DB' }
const statements = ['select 1', 'show server_version', "select current_setting('transaction_read_only')"]

function recordedConnect(query?: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>) {
  const calls: string[] = []
  const end = vi.fn(async () => {})
  const connect = vi.fn<PgConnect>(async () => ({
    query: async (sql) => {
      calls.push(sql)
      if (query) return query(sql)
      return { rows: [{ server_version: sql === statements[1] ? ' 16.4 ' : 'ignored' }] }
    },
    end,
  }))
  return { connect, calls, end }
}

const load = (options: PostgresOptions = {}, connection = CONNECTION) =>
  createPostgresProvider(options).load(settings, { env: { DEV_DB: connection } })

runProviderContract({
  makeProvider: (mode) => createPostgresProvider({
    connect: mode === 'recorded' ? recordedConnect().connect : async () => { throw new Error(CONNECTION) },
  }),
  settings,
  invalidSettings: [{}, { connection: CONNECTION }],
  secrets: { env: { DEV_DB: CONNECTION } },
})

describe('postgres provider', () => {
  it('is a database with one read and checks it with exactly three statements', async () => {
    const rec = recordedConnect()
    const p = load(rec)
    expect(p.kind).toBe('database')
    expect(p.capabilities()).toEqual(['status'])
    expect(p.isWrite('status')).toBe(false)
    expect(await p.read('status')).toMatchObject({
      state: 'ok',
      value: { reachable: true, serverVersion: '16.4', latencyMs: expect.any(Number) },
    })
    expect(rec.connect).toHaveBeenCalledWith(CONNECTION, expect.any(AbortSignal))
    expect(rec.connect).toHaveBeenCalledTimes(1)
    expect(rec.calls).toEqual(statements)
    expect(rec.end).toHaveBeenCalledTimes(1)
  })

  it('closes the connection after a failing statement', async () => {
    const rec = recordedConnect(async () => { throw new Error('query failed') })
    expect(await load(rec).read('status')).toMatchObject({ state: 'unknown' })
    expect(rec.calls).toEqual(['select 1'])
    expect(rec.end).toHaveBeenCalledTimes(1)
  })

  it('does not resolve the secret when no driver is supplied', async () => {
    const keychain = vi.fn(async () => CONNECTION)
    const p = createPostgresProvider().load({ connection: 'keychain:DEV_DB' }, { keychain })
    expect(await p.read('status')).toMatchObject({ state: 'unknown', reason: 'No Postgres driver was supplied.' })
    expect(keychain).not.toHaveBeenCalled()
  })

  it.each([
    ['https://db.example.test/database', 'The connection must use postgres:// or postgresql://.'],
    ['postgresql:///database', 'The connection has no host.'],
    ['postgres://db.example.test/database', 'The connection does not require TLS.'],
    ['postgres://db.example.test/database?sslmode=prefer', 'The connection does not require TLS.'],
    ['postgres://localhost/database?host=db.example.test', 'The connection string is invalid.'],
  ])('refuses %s before connecting', async (connection, reason) => {
    const rec = recordedConnect()
    expect(await load(rec, connection).read('status')).toMatchObject({ state: 'unknown', reason })
    expect(rec.connect).not.toHaveBeenCalled()
  })

  it.each(['localhost', '127.0.0.1', '[::1]'])('allows %s without TLS', async (host) => {
    expect((await load(recordedConnect(), `postgres://${host}/db`).read('status')).state).toBe('ok')
  })

  it.each(['sslmode=require', 'sslmode=verify-ca', 'sslmode=verify-full', 'ssl=true'])('allows remote connections with %s', async (tls) => {
    expect((await load(recordedConnect(), `postgres://db.example.test/database?${tls}`).read('status')).state).toBe('ok')
  })

  it('times out during a statement and closes the connection', async () => {
    const rec = recordedConnect(() => new Promise(() => {}))
    expect(await load({ ...rec, timeoutMs: 20 }).read('status')).toMatchObject({
      state: 'unknown',
      reason: 'The database did not answer within 0.02 seconds.',
    })
    expect(rec.calls).toEqual(['select 1'])
    expect(rec.end).toHaveBeenCalledTimes(1)
    expect(rec.connect.mock.calls[0]?.[1].aborted).toBe(true)
  })

  it('uses the default deadline during connect and closes a client arriving after it', async () => {
    vi.useFakeTimers()
    try {
      const rec = recordedConnect()
      let finishConnect!: () => void
      const p = load({
        connect: (connection, signal) => new Promise((resolve) => {
          finishConnect = () => resolve(rec.connect(connection, signal))
        }),
      })
      const reading = p.read('status')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await reading).toMatchObject({ state: 'unknown', reason: 'The database did not answer within 10 seconds.' })
      finishConnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(rec.calls).toEqual([])
      expect(rec.end).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['28P01', 'Database authentication failed.'],
    ['ECONNREFUSED', 'The database refused the connection.'],
    ['ETIMEDOUT', 'The database connection timed out.'],
    ['OTHER', 'The database status could not be read.'],
  ])('returns a fixed reason for %s without exposing connection details', async (code, reason) => {
    const connect: PgConnect = async () => {
      throw Object.assign(new Error(`${CONNECTION} ${USER} ${PASSWORD} ${HOST} ${DATABASE}`), { code })
    }
    const r = await load({ connect }).read('status')
    expect(r).toMatchObject({ state: 'unknown', reason })
    for (const secret of [CONNECTION, USER, PASSWORD, HOST, DATABASE]) expect(JSON.stringify(r)).not.toContain(secret)
  })

  it.each([undefined, '  ', 16, 'x'.repeat(41)])('answers unknown for an unusable server version (%s)', async (version) => {
    const rec = recordedConnect(async (sql) => ({ rows: [{ server_version: sql === statements[1] ? version : '16.4' }] }))
    expect(await load(rec).read('status')).toMatchObject({ state: 'unknown', reason: 'The database did not report a usable server version.' })
    expect(rec.calls).toEqual(statements)
    expect(rec.end).toHaveBeenCalledTimes(1)
  })

  it('scrubs connection details from the server version', async () => {
    const rec = recordedConnect(async () => ({ rows: [{ server_version: `16.4 ${PASSWORD}` }] }))
    const r = await load(rec).read('status')
    expect(r).toMatchObject({ state: 'ok', value: { serverVersion: '16.4 [secret]' } })
    expect(JSON.stringify(r)).not.toContain(PASSWORD)
  })

  it('answers unknown when the secret cannot be resolved', async () => {
    const rec = recordedConnect()
    const keychain = async () => { throw new Error(CONNECTION) }
    const p = createPostgresProvider(rec).load({ connection: 'keychain:DEV_DB' }, { keychain })
    const r = await p.read('status')
    expect(r).toMatchObject({ state: 'unknown', reason: 'The database connection secret could not be read.' })
    expect(JSON.stringify(r)).not.toContain(CONNECTION)
    expect(rec.connect).not.toHaveBeenCalled()
  })

  it('refuses raw connection settings at load', () => {
    expect(() => createPostgresProvider().load({ connection: CONNECTION }))
      .toThrow('connection must be a secret reference such as env:DEV_DB')
  })
})
