import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineProvider, isSecretRef, ok, unknown, type Provider, type ProviderKind, type Reading, type SettingsSchema } from '@extantape/parity-provider-kit'
import type { ParityConfig, SiteConfig } from '../packages/core/src/types.js'

// Made-up sites, recorded provider answers and a fake provider set. Every address is local only.

interface Recorded {
  readAt: string
  value: unknown
}
interface RecordedEnv {
  status?: Recorded
  lastDeploy?: Recorded
  ci?: Recorded
  waiting?: Recorded
  health?: Record<string, Recorded>
}
interface RecordedData {
  now: string
  sites: Record<string, { repo: string; environments: Record<string, RecordedEnv>; plan?: Recorded }>
  secrets: Record<string, string>
}

export const recorded: RecordedData = JSON.parse(readFileSync(fileURLToPath(new URL('./recorded.json', import.meta.url)), 'utf8'))
export const tenantsFile = fileURLToPath(new URL('./tenants.json', import.meta.url))
export const fixtureDir = fileURLToPath(new URL('.', import.meta.url))

// The clock the recorded answers were taken against.
export const fixtureNow = new Date(recorded.now)
export const fixtureSecrets = { env: recorded.secrets }

const stamp = (r: Recorded): Reading => ok(r.value, new Date(r.readAt))

export interface FakeOptions {
  // Capabilities that fail with a message, as `site/env/capability`. The message may repeat a secret on purpose.
  failing?: Record<string, string>
  // Capabilities that answer with something that is not a reading.
  garbage?: string[]
}

const schema = <S>(parse: (o: Record<string, unknown>) => S): SettingsSchema<S> => ({
  parse: (input) => parse((input ?? {}) as Record<string, unknown>),
})
const text = (o: Record<string, unknown>, key: string): string => {
  if (typeof o[key] !== 'string' || o[key] === '') throw new Error(`${key} is required`)
  return o[key] as string
}
const ref = (o: Record<string, unknown>, key: string): string => {
  if (!isSecretRef(o[key])) throw new Error(`${key} must be a secret reference`)
  return o[key] as string
}

// Builds the fake providers over the recorded answers. Real provider packages replace these one by one.
export function fakeProviderSet(opts: FakeOptions = {}) {
  const fail = (key: string): void => {
    const message = opts.failing?.[key]
    if (message !== undefined) throw new Error(message)
  }
  const answer = (key: string, r: Recorded | undefined, what: string): Reading => {
    fail(key)
    if (opts.garbage?.includes(key)) return { nope: true } as unknown as Reading
    return r ? stamp(r) : unknown(`nothing was recorded for ${what}`)
  }

  const host: Provider<{ site: string; env: string; token: string }> = defineProvider({
    name: 'fake-host',
    kind: 'host',
    settings: schema((o) => ({ site: text(o, 'site'), env: text(o, 'env'), token: ref(o, 'token') })),
    can: {
      status: async (ctx) => (await ctx.secrets.resolve(ctx.settings.token), answer(`${ctx.settings.site}/${ctx.settings.env}/status`, recorded.sites[ctx.settings.site]?.environments[ctx.settings.env]?.status, 'the version')),
      lastDeploy: async (ctx) => (await ctx.secrets.resolve(ctx.settings.token), answer(`${ctx.settings.site}/${ctx.settings.env}/lastDeploy`, recorded.sites[ctx.settings.site]?.environments[ctx.settings.env]?.lastDeploy, 'the last deploy')),
      health: async (ctx, input) => {
        const i = (input ?? {}) as { url?: string; path?: string }
        // Resolves the address as a real host provider would, and only to prove it can.
        await ctx.secrets.resolve(i.url ?? 'env:MISSING')
        const key = `${ctx.settings.site}/${ctx.settings.env}/health${i.path ?? '/'}`
        return answer(key, recorded.sites[ctx.settings.site]?.environments[ctx.settings.env]?.health?.[i.path ?? '/'], 'health')
      },
    },
  })

  const source: Provider<{ site: string }> = defineProvider({
    name: 'fake-source',
    kind: 'source',
    settings: schema((o) => ({ site: text(o, 'site') })),
    can: {
      ci: async (ctx, input) => {
        const branch = ((input ?? {}) as { branch?: string }).branch ?? ''
        return answer(`${ctx.settings.site}/${branch}/ci`, recorded.sites[ctx.settings.site]?.environments[branch]?.ci, 'CI')
      },
      compare: async (ctx, input) => {
        const head = ((input ?? {}) as { head?: string }).head ?? ''
        return answer(`${ctx.settings.site}/${head}/compare`, recorded.sites[ctx.settings.site]?.environments[head]?.waiting, 'the waiting changes')
      },
    },
  })

  const plan: Provider<{ site: string }> = defineProvider({
    name: 'fake-plan',
    kind: 'plan',
    settings: schema((o) => ({ site: text(o, 'site') })),
    can: { releasePlan: async (ctx) => answer(`${ctx.settings.site}/plan`, recorded.sites[ctx.settings.site]?.plan, 'the release plan') },
  })

  const db: Provider<{ secret: string }> = defineProvider({
    name: 'fake-db',
    kind: 'database' satisfies ProviderKind,
    settings: schema((o) => ({ secret: ref(o, 'secret') })),
    can: { status: async (ctx) => (await ctx.secrets.resolve(ctx.settings.secret), ok({ reachable: true })) },
  })

  return { host, source, plan, db }
}

const sources = fixtureSecrets

// One site with one tenant: three environments, a health address each on the dev one only.
export function singleTenantSite(opts: FakeOptions = {}): SiteConfig {
  const p = fakeProviderSet(opts)
  const host = (env: string) => p.host.load({ site: 'meadow-notes', env, token: 'env:FIXTURE_TOKEN' }, sources)
  return {
    name: 'meadow-notes',
    source: p.source.load({ site: 'meadow-notes' }, sources),
    plan: p.plan.load({ site: 'meadow-notes' }, sources),
    environments: [
      { name: 'dev', branch: 'dev', host: host('dev'), db: p.db.load({ secret: 'env:MEADOW_DEV_DB' }, sources), health: { url: 'env:MEADOW_DEV_URL' } },
      { name: 'test', branch: 'test', host: host('test') },
      { name: 'prod', branch: 'prod', host: host('prod'), health: { url: 'env:MEADOW_PROD_URL' }, release: { mode: 'manual' } },
    ],
  }
}

// One site with tenants, each with a slug and a health path. Domains stay local.
export function multiTenantSite(opts: FakeOptions = {}): SiteConfig {
  const p = fakeProviderSet(opts)
  const host = (env: string) => p.host.load({ site: 'harbor-and-pine', env, token: 'env:FIXTURE_TOKEN' }, sources)
  return {
    name: 'harbor-and-pine',
    source: p.source.load({ site: 'harbor-and-pine' }, sources),
    environments: [
      { name: 'dev', branch: 'dev', host: host('dev'), health: { url: 'env:HARBOR_DEV_URL' } },
      { name: 'prod', branch: 'prod', host: host('prod'), health: { url: 'env:HARBOR_PROD_URL' }, release: { mode: 'automatic' } },
    ],
    tenants: { from: 'local:tenants.json' },
  }
}

export const fixtureConfig = (opts: FakeOptions = {}): ParityConfig => ({
  branding: { name: 'Example', colors: { primary: '#2f6f5e' } },
  release: { mode: 'manual' },
  staleAfter: '5m',
  sites: [singleTenantSite(opts), multiTenantSite(opts)],
})
