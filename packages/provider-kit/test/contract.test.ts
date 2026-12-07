import { describe, expect, it, vi } from 'vitest'
import { runProviderContract } from '../src/contract.js'
import { contractChecks, type ContractMode, type ContractOptions } from '../src/checks.js'
import { defineProvider, ok, unknown, type Provider } from '../src/index.js'
import { failingService, fakeFixtures, fakeSchema, makeFakeProvider, recordedService, type FakeSettings } from './fake-provider.js'

// The good fake passes every check.
let recorded = recordedService()
runProviderContract<FakeSettings>({
  ...fakeFixtures,
  makeProvider: (mode) => {
    if (mode === 'recorded') recorded = recordedService()
    return makeFakeProvider(mode === 'recorded' ? recorded : failingService())
  },
  writeCount: () => recorded.deployed.length,
})

const SECRET = fakeFixtures.secrets.env.EXAMPLE_TOKEN

function optionsFor(make: (mode: ContractMode) => Provider<FakeSettings>): ContractOptions<FakeSettings> {
  return { ...fakeFixtures, makeProvider: make }
}

async function failures(options: ContractOptions<FakeSettings>): Promise<string[]> {
  const out: string[] = []
  for (const c of contractChecks(options)) {
    try {
      await c.run()
    } catch (e) {
      out.push(`${c.name}: ${(e as Error).message}`)
    }
  }
  return out
}

describe('the contract fails a bad provider', () => {
  it('passes the good fake, so the failures below are real', async () => {
    expect(await failures(optionsFor((m) => makeFakeProvider(m === 'recorded' ? recordedService() : failingService())))).toEqual([])
  })

  it('catches a provider that reports zero when the service is down', async () => {
    const bad = (mode: ContractMode): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-zero',
        kind: 'host',
        settings: fakeSchema,
        can: { status: async (ctx) => (mode === 'failing' ? ok(0, ctx.now()) : ok({ version: '1' }, ctx.now())) },
      })
    const found = await failures(optionsFor(bad))
    expect(found.join('\n')).toMatch(/failed read must be unknown/)
  })

  it('catches an unknown reading with no reason', async () => {
    const bad = (): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-reason',
        kind: 'host',
        settings: fakeSchema,
        can: { status: async (ctx) => ({ state: 'unknown', readAt: ctx.now().toISOString() }) },
      })
    const found = await failures(optionsFor(bad))
    expect(found.join('\n')).toMatch(/needs a reason/)
  })

  it('catches a read that throws when the service is down', async () => {
    const bad = (mode: ContractMode): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-throws',
        kind: 'host',
        settings: fakeSchema,
        can: {
          status: async (ctx) => {
            if (mode === 'failing') throw new Error('boom')
            return ok(1, ctx.now())
          },
        },
      })
    expect((await failures(optionsFor(bad))).join('\n')).toMatch(/read threw/)
  })

  it('catches a provider that accepts invalid settings', async () => {
    const bad = (): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-settings',
        kind: 'host',
        settings: { parse: (i) => i as FakeSettings },
        can: { status: async (ctx) => ok(1, ctx.now()) },
      })
    expect((await failures(optionsFor(bad))).join('\n')).toMatch(/invalid settings were accepted/)
  })

  it('catches a settings message that repeats a secret', async () => {
    const bad = (): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-echo',
        kind: 'host',
        settings: {
          parse: (i) => {
            const o = i as Partial<FakeSettings>
            if (o.token !== 'env:EXAMPLE_TOKEN') throw new Error(`the token ${SECRET} is not accepted here, use a reference`)
            return o as FakeSettings
          },
        },
        can: { status: async (ctx) => ok(1, ctx.now()) },
      })
    expect((await failures(optionsFor(bad))).join('\n')).toMatch(/repeats a secret/)
  })

  it('catches a write that acts while planning', async () => {
    let writes = 0
    const bad = (): Provider<FakeSettings> => {
      writes = 0
      return defineProvider<FakeSettings>({
        name: 'bad-plan',
        kind: 'host',
        settings: fakeSchema,
        can: {
          deploy: {
            async plan() {
              writes++
              return { kind: 'plan', action: 'deploy', summary: 'Deploys it.', steps: ['Deploy'], reversible: false }
            },
            async apply(ctx) {
              writes++
              return ok('done', ctx.now())
            },
          },
        },
      })
    }
    const found = await failures({ ...optionsFor(bad), writeCount: () => writes })
    expect(found.join('\n')).toMatch(/planning ran the action/)
  })

  it('catches an invalid plan', async () => {
    const bad = (): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-steps',
        kind: 'host',
        settings: fakeSchema,
        can: {
          deploy: {
            plan: async () => ({ kind: 'plan', action: 'deploy', summary: 'Deploys it.', steps: [], reversible: false }),
            apply: async (ctx) => ok('done', ctx.now()),
          },
        },
      })
    expect((await failures(optionsFor(bad))).join('\n')).toMatch(/not valid/)
  })

  it('catches a secret in a reason', async () => {
    const bad = (): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-leak',
        kind: 'host',
        settings: fakeSchema,
        can: {
          status: async (ctx) => {
            const token = await ctx.secrets.resolve(ctx.settings.token)
            return unknown(`the host refused ${token}`, ctx.now())
          },
        },
      })
    expect((await failures(optionsFor(bad))).join('\n')).toMatch(/secret value appeared/)
  })

  it('catches a secret written to the console', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const bad = (): Provider<FakeSettings> =>
      defineProvider<FakeSettings>({
        name: 'bad-log',
        kind: 'host',
        settings: fakeSchema,
        can: {
          status: async (ctx) => {
            console.log('using', await ctx.secrets.resolve(ctx.settings.token))
            return ok(1, ctx.now())
          },
        },
      })
    expect((await failures(optionsFor(bad))).join('\n')).toMatch(/secret value appeared/)
    vi.restoreAllMocks()
  })

  it('catches fixtures with a secret too short to check', async () => {
    const good = (m: ContractMode) => makeFakeProvider(m === 'recorded' ? recordedService() : failingService())
    const found = await failures({ ...optionsFor(good), secrets: { env: { EXAMPLE_TOKEN: 'abc' } } })
    expect(found.join('\n')).toMatch(/at least 8 characters/)
  })
})
