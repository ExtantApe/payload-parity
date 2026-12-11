import { ProviderSettingsError, createCallContext, type ReadCapability } from '@extantape/parity-provider-kit'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { describe, expect, it, vi } from 'vitest'
import { ATLAS_ACCEPT, createMongoDbAtlasProvider, type AtlasSettings, type FetchInit, type FetchLike } from '../src/index.js'

const env = {
  DEV_ATLAS_GROUP: '0123456789abcdef01234567',
  DEV_ATLAS_CLUSTER: 'ExampleCluster-01',
  DEV_ATLAS_TOKEN: 'madeUpAtlasToken1234567890',
}
const settings = {
  groupId: 'env:DEV_ATLAS_GROUP',
  clusterName: 'env:DEV_ATLAS_CLUSTER',
  token: 'env:DEV_ATLAS_TOKEN',
} satisfies AtlasSettings
const url = `https://cloud.mongodb.com/api/atlas/v2/groups/${env.DEV_ATLAS_GROUP}/clusters/${env.DEV_ATLAS_CLUSTER}`
const idle = { stateName: 'IDLE', paused: false, mongoVersion: '8.0.12' }
const errorBody = { detail: 'made-up error detail', ...env }
const invalidSettings = Object.keys(settings).map((field) => ({ ...settings, [field]: env.DEV_ATLAS_TOKEN }))

function recordedFetch(body: unknown = idle, status = 200, expectedUrl = url) {
  const calls: { url: string; init: FetchInit }[] = []
  const json = vi.fn(async () => body)
  const fetch: FetchLike = async (address, init) => {
    calls.push({ url: address, init })
    const code = address === expectedUrl && init.method === 'GET' ? status : 404
    return { ok: code >= 200 && code < 300, status: code, json }
  }
  return { calls, fetch, json }
}

runProviderContract({
  makeProvider: (mode) => createMongoDbAtlasProvider({
    fetch: mode === 'recorded' ? recordedFetch().fetch : recordedFetch(errorBody, 503).fetch,
  }),
  settings,
  invalidSettings,
  secrets: { env },
})

describe('MongoDB Atlas', () => {
  it('reads only cluster status with the exact Atlas request', async () => {
    const recorded = recordedFetch()
    const provider = createMongoDbAtlasProvider({ fetch: recorded.fetch }).load(settings, { env })
    expect(provider.kind).toBe('database')
    expect(provider.capabilities()).toEqual(['status'])
    expect(provider.isWrite('status')).toBe(false)
    expect((await provider.read('status')).state).toBe('ok')
    expect(ATLAS_ACCEPT).toBe('application/vnd.atlas.2025-03-12+json')
    expect(recorded.calls).toEqual([{
      url,
      init: {
        method: 'GET',
        headers: { Authorization: `Bearer ${env.DEV_ATLAS_TOKEN}`, Accept: ATLAS_ACCEPT },
        redirect: 'error',
        signal: expect.any(AbortSignal),
      },
    }])
  })

  it('resolves the token on each read', async () => {
    const current = { ...env }
    const recorded = recordedFetch()
    const provider = createMongoDbAtlasProvider({ fetch: recorded.fetch }).load(settings, { env: current })
    expect(recorded.calls).toHaveLength(0)
    await provider.read('status')
    current.DEV_ATLAS_TOKEN = 'anotherMadeUpToken'
    await provider.read('status')
    expect(recorded.calls.map(({ init }) => init.headers.Authorization)).toEqual([
      `Bearer ${env.DEV_ATLAS_TOKEN}`,
      'Bearer anotherMadeUpToken',
    ])
  })

  it.each([
    ['IDLE', false, 'ok'],
    ['IDLE', true, 'check'],
    ['CREATING', false, 'check'],
    ['UPDATING', false, 'check'],
    ['REPAIRING', false, 'check'],
    ['DELETING', false, 'failed'],
    ['DELETING', true, 'failed'],
    ['UNRECOGNIZED', false, 'unknown'],
    ['UNRECOGNIZED', true, 'check'],
  ])('maps %s with paused=%s to %s', async (stateName, paused, state) => {
    const { fetch } = recordedFetch({ ...idle, stateName, paused, ...env })
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env }).read('status')
    expect(reading.state).toBe(state)
    if (state !== 'ok') expect(reading.reason).toMatch(/\S/)
    expect(reading.value).toEqual(state === 'ok' || state === 'check'
      ? { state: stateName, paused, mongoVersion: idle.mongoVersion }
      : undefined)
    for (const secret of Object.values(env)) expect(JSON.stringify(reading)).not.toContain(secret)
  })

  it.each([
    [401, 'Atlas refused the token.'],
    [403, 'Atlas refused the token.'],
    [404, 'Atlas has no such cluster.'],
    [429, 'Atlas asked us to slow down.'],
    [302, 'Atlas answered 302.'],
    [503, 'Atlas answered 503.'],
  ])('refuses status %i without reading the body', async (status, reason) => {
    const { fetch, json } = recordedFetch(errorBody, status)
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env }).read('status')
    expect(reading).toEqual({ state: 'unknown', reason, readAt: expect.any(String) })
    expect(json).not.toHaveBeenCalled()
    for (const detail of Object.values(errorBody)) expect(JSON.stringify(reading)).not.toContain(detail)
  })

  it.each([
    ['DEV_ATLAS_GROUP', '0123456789ABCDEF01234567'],
    ['DEV_ATLAS_GROUP', 'abc'],
    ['DEV_ATLAS_GROUP', env.DEV_ATLAS_GROUP + '/'],
    ['DEV_ATLAS_GROUP', env.DEV_ATLAS_GROUP + '\n'],
    ['DEV_ATLAS_CLUSTER', '../another-cluster'],
    ['DEV_ATLAS_CLUSTER', 'prod%2Fmain'],
    ['DEV_ATLAS_CLUSTER', 'prod?main'],
    ['DEV_ATLAS_CLUSTER', 'prod#main'],
    ['DEV_ATLAS_CLUSTER', 'prod\n'],
    ['DEV_ATLAS_CLUSTER', '.'],
    ['DEV_ATLAS_CLUSTER', 'ｐrod'],
    ['DEV_ATLAS_CLUSTER', '-leading'],
    ['DEV_ATLAS_CLUSTER', 'a'.repeat(65)],
    ['DEV_ATLAS_TOKEN', ''],
  ])('refuses invalid %s before fetching', async (field, value) => {
    const { fetch, calls } = recordedFetch()
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env: { ...env, [field]: value } }).read('status')
    expect(reading).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/\S/) })
    expect(calls).toHaveLength(0)
  })

  it.each(['p', 'a', '8', 'I', 'dev', 'state'])('refuses the colliding name %s before fetching', async (clusterName) => {
    const { fetch, calls } = recordedFetch()
    const provider = createMongoDbAtlasProvider({ fetch }).load(settings, { env: { ...env, DEV_ATLAS_CLUSTER: clusterName } })
    const reading = await provider.read('status')
    expect(reading).toEqual({
      state: 'unknown',
      reason: 'The cluster name or id is too short to report safely.',
      readAt: expect.any(String),
    })
    expect(new Date(reading.readAt).toISOString()).toBe(reading.readAt)
    expect(calls).toHaveLength(0)
  })

  it.each(['prod-main', 'Cluster0'])('reports an intact reading for %s', async (clusterName) => {
    const expectedUrl = url.replace(env.DEV_ATLAS_CLUSTER, clusterName)
    const { fetch, calls } = recordedFetch(idle, 200, expectedUrl)
    const provider = createMongoDbAtlasProvider({ fetch }).load(settings, { env: { ...env, DEV_ATLAS_CLUSTER: clusterName } })
    const reading = await provider.read('status')
    expect(reading).toEqual({
      state: 'ok',
      value: { state: 'IDLE', paused: false, mongoVersion: '8.0.12' },
      readAt: expect.any(String),
    })
    expect(new Date(reading.readAt).toISOString()).toBe(reading.readAt)
    expect(calls).toHaveLength(1)
  })

  it.each(invalidSettings)('refuses raw values at load (%#)', (input) => {
    const { fetch } = recordedFetch()
    const load = () => createMongoDbAtlasProvider({ fetch }).load(input, { env })
    expect(load).toThrow(ProviderSettingsError)
    expect(load).toThrow(/must be a secret reference/)
    expect(load).not.toThrow(new RegExp(env.DEV_ATLAS_TOKEN))
  })

  it.each([
    null,
    [],
    {},
    { ...idle, stateName: undefined },
    { ...idle, stateName: 1 },
    { ...idle, stateName: 'Idle' },
    { ...idle, stateName: 'A'.repeat(31) },
    { ...idle, paused: undefined },
    { ...idle, paused: 'false' },
    { ...idle, mongoVersion: undefined },
    { ...idle, mongoVersion: 8 },
    { ...idle, mongoVersion: '8.0.1-extra' },
    { ...idle, mongoVersion: '8.0.1.2' },
  ].map((body) => ({ body })))('refuses a malformed body (%#)', async ({ body }) => {
    const { fetch } = recordedFetch(body)
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env }).read('status')
    expect(reading).toEqual({ state: 'unknown', reason: expect.stringMatching(/\S/), readAt: expect.any(String) })
  })

  it.each(['fetch', 'json'])('keeps raw %s errors out of the reading', async (stage) => {
    const fail = async () => { throw new Error(JSON.stringify(errorBody)) }
    const fetch: FetchLike = stage === 'fetch' ? fail : async () => ({ ok: true, status: 200, json: fail })
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env }).read('status')
    expect(reading).toMatchObject({ state: 'unknown', reason: expect.stringMatching(/\S/) })
    for (const detail of Object.values(errorBody)) expect(JSON.stringify(reading)).not.toContain(detail)
  })

  it('refuses a version with a million-digit component', async () => {
    const { fetch } = recordedFetch({ ...idle, mongoVersion: '8.' + '9'.repeat(1_000_000) })
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env }).read('status')
    expect(reading).toMatchObject({ state: 'unknown', reason: 'Atlas did not report a usable cluster status.' })
  })

  it.each(['CR', 'LF'])('refuses a token containing %s without leaking it', async (lineEnding) => {
    const sources = { ...env, DEV_ATLAS_TOKEN: env.DEV_ATLAS_TOKEN + (lineEnding === 'CR' ? '\r' : '\n') + 'suffix' }
    const { fetch, calls } = recordedFetch()
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env: sources }).read('status')
    expect(reading).toMatchObject({ state: 'unknown', reason: 'The Atlas cluster status could not be read.' })
    for (const secret of Object.values(env)) expect(JSON.stringify(reading)).not.toContain(secret)
    expect(calls).toHaveLength(0)
  })

  it('keeps redirect errors out of the reading', async () => {
    const fetch = vi.fn<FetchLike>(async (_url, init) => {
      if (init.redirect === 'error') throw new TypeError('fetch failed', { cause: new Error(JSON.stringify(errorBody)) })
      return { ok: true, status: 200, json: async () => idle }
    })
    const reading = await createMongoDbAtlasProvider({ fetch }).load(settings, { env }).read('status')
    expect(reading).toMatchObject({ state: 'unknown', reason: 'The Atlas cluster status could not be read.' })
    expect(fetch).toHaveBeenCalledOnce()
    for (const detail of Object.values(errorBody)) expect(JSON.stringify(reading)).not.toContain(detail)
  })

  it.each([
    [{ ...env, DEV_ATLAS_CLUSTER: 'IDLE' }, idle],
    [{ ...env, DEV_ATLAS_TOKEN: '8.0.12' }, idle],
    [{ ...env, DEV_ATLAS_GROUP: '1'.repeat(24) }, { ...idle, mongoVersion: `8.${'1'.repeat(24)}` }],
  ] as const)('refuses when an otherwise valid result would expose a secret (%#)', async (sources, body) => {
    const fetch: FetchLike = async () => ({ ok: true, status: 200, json: async () => body })
    const provider = createMongoDbAtlasProvider({ fetch })
    const { ctx } = createCallContext(settings, { env: sources })
    const reading = await (provider.can.status as ReadCapability<AtlasSettings>)(ctx)
    expect(reading).toMatchObject({ state: 'unknown' })
    for (const secret of Object.values(sources)) expect(JSON.stringify(reading)).not.toContain(secret)
  })

  it('refuses a token colliding with a reason even when calling the capability directly', async () => {
    const { fetch } = recordedFetch(errorBody, 401)
    const provider = createMongoDbAtlasProvider({ fetch })
    const { ctx } = createCallContext(settings, { env: { ...env, DEV_ATLAS_TOKEN: 'refused' } })
    const reading = await (provider.can.status as ReadCapability<AtlasSettings>)(ctx)
    expect(reading).toMatchObject({ state: 'unknown', reason: 'The cluster name or id is too short to report safely.' })
  })

  it('reports a timeout and aborts the request', async () => {
    const fetch: FetchLike = async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error(env.DEV_ATLAS_TOKEN)), { once: true })
    })
    const recording = vi.fn(fetch)
    const provider = createMongoDbAtlasProvider({ fetch: recording, timeoutMs: 5 }).load(settings, { env })
    expect(await provider.read('status')).toMatchObject({ state: 'unknown', reason: 'The Atlas request timed out.' })
    expect(recording.mock.calls[0]?.[1].signal.aborted).toBe(true)
    // Vitest fails the run on an unhandled rejection. Give Node a turn to report one.
    await new Promise<void>((resolve) => setImmediate(resolve))
  })

  it.each(['fetch', 'json'])('times out while %s is pending regardless of the signal', async (stage) => {
    let rejectPending: (() => void) | undefined
    const pending = new Promise<never>((_, reject) => {
      rejectPending = () => reject(new Error(env.DEV_ATLAS_TOKEN))
    })
    const json = vi.fn(() => pending)
    const fetch = vi.fn<FetchLike>(async () => stage === 'fetch' ? pending : { ok: true, status: 200, json })
    const provider = createMongoDbAtlasProvider({ fetch, timeoutMs: 5 }).load(settings, { env })
    const reading = await provider.read('status')
    expect(reading).toMatchObject({ state: 'unknown', reason: 'The Atlas request timed out.' })
    expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true)
    expect(json).toHaveBeenCalledTimes(stage === 'json' ? 1 : 0)
    if (stage === 'fetch') rejectPending?.()
    await new Promise<void>((resolve) => setImmediate(resolve))
  })
})
