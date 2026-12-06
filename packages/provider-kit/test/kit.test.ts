import { describe, expect, it } from 'vitest'
import {
  ProviderCallError,
  ProviderDefinitionError,
  ProviderSettingsError,
  SecretError,
  check,
  createSecretAccess,
  defineProvider,
  isPlan,
  isReading,
  isSecretRef,
  ok,
  parseSecretRef,
  planProblems,
  readingProblems,
  redact,
  unknown,
  type Capability,
} from '../src/index.js'
import { failingService, fakeFixtures, fakeSchema, makeFakeProvider, recordedService } from './fake-provider.js'

const sources = { env: fakeFixtures.secrets.env }

describe('defineProvider', () => {
  const base = { name: 'example', kind: 'host' as const, settings: fakeSchema, can: { status: async () => ok(1) } }

  it('accepts a good definition', () => {
    expect(defineProvider(base).name).toBe('example')
  })

  it('refuses a bad name, kind, schema or empty can', () => {
    expect(() => defineProvider({ ...base, name: 'Bad Name' })).toThrow(ProviderDefinitionError)
    expect(() => defineProvider({ ...base, kind: 'cloud' as never })).toThrow(/kind must be one of/)
    expect(() => defineProvider({ ...base, settings: {} as never })).toThrow(/schema/)
    expect(() => defineProvider({ ...base, can: {} })).toThrow(/at least one/)
    expect(() => defineProvider({ ...base, can: { 'Not-Camel': async () => ok(1) } })).toThrow(/camelCase/)
    expect(() => defineProvider({ ...base, can: { status: 'nope' as unknown as Capability<unknown> } })).toThrow(/read function/)
  })

  it('accepts every kind in the design', () => {
    for (const kind of ['host', 'database', 'source', 'payload', 'assistant', 'plan', 'notifier'] as const) {
      expect(defineProvider({ ...base, kind }).kind).toBe(kind)
    }
  })
})

describe('loading', () => {
  it('validates settings at load and names the provider in the refusal', () => {
    const p = makeFakeProvider(recordedService())
    expect(() => p.load({}, sources)).toThrow(ProviderSettingsError)
    expect(() => p.load({}, sources)).toThrow(/fake-host/)
  })

  it('lists only what the provider can do', () => {
    const loaded = makeFakeProvider(recordedService()).load(fakeFixtures.settings, sources)
    expect(loaded.capabilities()).toEqual(['status', 'deploy'])
    expect(loaded.isWrite('deploy')).toBe(true)
    expect(loaded.isWrite('status')).toBe(false)
  })

  it('refuses a capability it does not have', async () => {
    const loaded = makeFakeProvider(recordedService()).load(fakeFixtures.settings, sources)
    expect((await loaded.read('logs')).state).toBe('unknown')
    await expect(loaded.plan('logs')).rejects.toThrow(ProviderCallError)
    expect((await loaded.read('toString')).state).toBe('unknown')
  })
})

describe('reads', () => {
  it('returns the recorded reading', async () => {
    const loaded = makeFakeProvider(recordedService()).load(fakeFixtures.settings, sources)
    const r = await loaded.read('status')
    expect(r.state).toBe('ok')
    expect(r.value).toEqual({ version: '1.4.0', commit: 'a1b2c3d' })
  })

  it('turns a failure into unknown with a reason, never zero or empty', async () => {
    const loaded = makeFakeProvider(failingService()).load(fakeFixtures.settings, sources)
    const r = await loaded.read('status')
    expect(r.state).toBe('unknown')
    expect(r.reason).toBeTruthy()
    expect(r.value).toBeUndefined()
  })

  it('catches a provider that throws, and scrubs secrets from the reason', async () => {
    const p = defineProvider({
      name: 'thrower',
      kind: 'host',
      settings: fakeSchema,
      can: {
        status: async (ctx) => {
          const token = await ctx.secrets.resolve(ctx.settings.token)
          throw new Error(`refused ${token}`)
        },
      },
    }).load(fakeFixtures.settings, sources)
    const r = await p.read('status')
    expect(r.state).toBe('unknown')
    expect(r.reason).not.toContain(fakeFixtures.secrets.env.EXAMPLE_TOKEN)
    expect(r.reason).toContain('[secret]')
  })

  it('turns an invalid answer into unknown', async () => {
    const p = defineProvider({
      name: 'sloppy',
      kind: 'host',
      settings: fakeSchema,
      can: { status: (async () => ({ state: 'fine' })) as unknown as Capability<unknown> },
    }).load(fakeFixtures.settings, sources)
    expect((await p.read('status')).state).toBe('unknown')
  })

  it('will not run a write as a read', async () => {
    const loaded = makeFakeProvider(recordedService()).load(fakeFixtures.settings, sources)
    expect((await loaded.read('deploy')).state).toBe('unknown')
  })
})

describe('writes are plan first', () => {
  it('plans without acting, and a dry run is the default', async () => {
    const service = recordedService()
    const loaded = makeFakeProvider(service).load(fakeFixtures.settings, sources)
    const plan = await loaded.plan('deploy')
    expect(isPlan(plan)).toBe(true)
    const dry = await loaded.apply('deploy', plan)
    expect(dry).toMatchObject({ dryRun: true })
    expect(dry.result).toBeUndefined()
    expect(service.deployed).toEqual([])
  })

  it('acts only when asked with dryRun false', async () => {
    const service = recordedService()
    const loaded = makeFakeProvider(service).load(fakeFixtures.settings, sources)
    const plan = await loaded.plan('deploy')
    const done = await loaded.apply('deploy', plan, { dryRun: false })
    expect(done.dryRun).toBe(false)
    expect(done.result?.state).toBe('ok')
    expect(service.deployed).toEqual(['example-site'])
  })

  it('reports a failed write as a reading, not a throw', async () => {
    const loaded = makeFakeProvider(failingService()).load(fakeFixtures.settings, sources)
    const done = await loaded.apply('deploy', await loaded.plan('deploy'), { dryRun: false })
    expect(done.result?.state).toBe('unknown')
    expect(done.result?.reason).toBeTruthy()
  })

  it('refuses to plan a read', async () => {
    const loaded = makeFakeProvider(recordedService()).load(fakeFixtures.settings, sources)
    await expect(loaded.plan('status')).rejects.toThrow(/only reads/)
  })

  it('rejects an invalid plan from a provider', async () => {
    const p = defineProvider({
      name: 'badplan',
      kind: 'host',
      settings: fakeSchema,
      can: { deploy: { plan: (async () => ({ kind: 'plan' })) as never, apply: async () => ok(1) } },
    }).load(fakeFixtures.settings, sources)
    await expect(p.plan('deploy')).rejects.toThrow(/not valid/)
  })
})

describe('readings and plans', () => {
  it('require a reason unless ok, and no value when unknown', () => {
    expect(isReading(ok(1))).toBe(true)
    expect(isReading(unknown('no answer'))).toBe(true)
    expect(isReading(check('stale', 3))).toBe(true)
    expect(readingProblems({ state: 'unknown', readAt: new Date().toISOString() })).toContain('a reading that is not ok needs a reason')
    expect(readingProblems({ state: 'unknown', reason: 'x', value: 0, readAt: new Date().toISOString() })).toHaveLength(1)
    expect(readingProblems({ state: 'ok', readAt: 'yesterday', value: 1 })).toContain('readAt is not an ISO time')
    expect(readingProblems(null)).toEqual(['not an object'])
  })

  it('require plan steps and a summary', () => {
    expect(planProblems({ kind: 'plan', action: 'a', summary: 's', steps: ['x'], reversible: true })).toEqual([])
    expect(planProblems({ kind: 'plan', action: 'a', summary: '', steps: [], reversible: 'yes' })).toHaveLength(3)
  })
})

describe('secret references', () => {
  it('recognises env and keychain references only', () => {
    expect(isSecretRef('env:EXAMPLE_TOKEN')).toBe(true)
    expect(isSecretRef('keychain:example-token')).toBe(true)
    expect(isSecretRef('tok-made-up-1234567890')).toBe(false)
    expect(isSecretRef('file:/etc/passwd')).toBe(false)
  })

  it('refuses a raw value without repeating it', () => {
    try {
      parseSecretRef('tok-made-up-1234567890')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(SecretError)
      expect((e as Error).message).not.toContain('tok-made-up')
    }
  })

  it('resolves on demand from env and keychain, and tracks what it handed out', async () => {
    const access = createSecretAccess({ env: { A_KEY: 'value-from-env' }, keychain: async (n) => (n === 'k' ? 'value-from-keychain' : undefined) })
    expect(await access.resolve('env:A_KEY')).toBe('value-from-env')
    expect(await access.resolve('keychain:k')).toBe('value-from-keychain')
    expect([...access.seen]).toEqual(['value-from-env', 'value-from-keychain'])
    await expect(access.resolve('env:MISSING')).rejects.toThrow(/not available/)
    await expect(access.resolve('keychain:other')).rejects.toThrow(/not available/)
  })

  it('keeps nothing between calls', async () => {
    const env: Record<string, string | undefined> = { A_KEY: 'first-value-1' }
    const one = createSecretAccess({ env })
    await one.resolve('env:A_KEY')
    env.A_KEY = 'second-value-2'
    const two = createSecretAccess({ env })
    expect(await two.resolve('env:A_KEY')).toBe('second-value-2')
    expect(two.seen.has('first-value-1')).toBe(false)
  })

  it('redacts every occurrence of a value', () => {
    expect(redact('a abc-12345 b abc-12345', ['abc-12345'])).toBe('a [secret] b [secret]')
    expect(redact('nothing here', [''])).toBe('nothing here')
  })
})
