import { check, defineProvider, isSecretRef, ok, unknown, type Provider, type SettingsSchema } from '../src/index.js'
import type { ContractOptions } from '../src/checks.js'

export interface FakeSettings {
  project: string
  token: string
}

// A hand-written schema. Any object with a parse that throws on bad input works, Zod included.
export const fakeSchema: SettingsSchema<FakeSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (typeof o.project !== 'string' || o.project === '') throw new Error('project is required, for example "example-site"')
    if (!isSecretRef(o.token)) throw new Error('token must be a secret reference such as env:EXAMPLE_TOKEN')
    return { project: o.project, token: o.token }
  },
}

// Stands in for the outside service. 'recorded' answers from a made-up fixture.
// 'failing' behaves like an outage.
export interface FakeService {
  status(token: string, project: string): Promise<{ version: string; commit: string }>
  deploy(token: string, project: string): Promise<string>
}

export const recordedService = (): FakeService & { deployed: string[] } => {
  const deployed: string[] = []
  return {
    deployed,
    async status(_token, project) {
      return { version: '1.4.0', commit: project === 'example-site' ? 'a1b2c3d' : '0000000' }
    },
    async deploy(_token, project) {
      deployed.push(project)
      return 'deploy-17'
    },
  }
}

export const failingService = (): FakeService => ({
  async status() {
    throw new Error('the service did not answer')
  },
  async deploy() {
    throw new Error('the service did not answer')
  },
})

export function makeFakeProvider(service: FakeService): Provider<FakeSettings> {
  return defineProvider<FakeSettings>({
    name: 'fake-host',
    kind: 'host',
    settings: fakeSchema,
    can: {
      async status(ctx) {
        try {
          const token = await ctx.secrets.resolve(ctx.settings.token)
          const s = await service.status(token, ctx.settings.project)
          return s.version === '' ? check('no version is set yet') : ok(s, ctx.now())
        } catch (e) {
          return unknown((e as Error).message, ctx.now())
        }
      },
      deploy: {
        async plan(ctx) {
          return {
            kind: 'plan',
            action: 'deploy',
            summary: `Deploy ${ctx.settings.project} to the host.`,
            steps: ['Build the latest commit', 'Switch traffic to the new build'],
            reversible: true,
          }
        },
        async apply(ctx) {
          try {
            const token = await ctx.secrets.resolve(ctx.settings.token)
            return ok({ id: await service.deploy(token, ctx.settings.project) }, ctx.now())
          } catch (e) {
            return unknown((e as Error).message, ctx.now())
          }
        },
      },
    },
  })
}

export const fakeFixtures = {
  settings: { project: 'example-site', token: 'env:EXAMPLE_TOKEN' },
  invalidSettings: [{}, { project: 'example-site' }, { project: 'example-site', token: 'plain-value-not-a-reference' }],
  secrets: { env: { EXAMPLE_TOKEN: 'tok-made-up-1234567890' } },
} satisfies Partial<ContractOptions>
