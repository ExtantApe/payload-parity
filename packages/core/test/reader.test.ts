import { check, defineProvider, ok, type LoadedProvider } from '@extantape/parity-provider-kit'
import { describe, expect, it } from 'vitest'
import { buildSnapshot, readCapability, readSite, validateConfig } from '../src/index.js'
import { fixtureNow, multiTenantSite, singleTenantSite } from '../../../fixtures/index.js'

const refs = new Set(['env:FIXTURE_TOKEN'])

describe('readCapability', () => {
  it('turns a missing provider, a missing capability and a write into unknown with a reason', async () => {
    const site = singleTenantSite()
    expect(await readCapability(undefined, 'ci', {}, fixtureNow, refs)).toMatchObject({ state: 'unknown', reason: 'no provider is configured for ci' })
    expect(await readCapability(site.source, 'logs', {}, fixtureNow, refs)).toMatchObject({ state: 'unknown', reason: 'fake-source does not offer logs' })
  })

  it('refuses to call a write as a read', async () => {
    const write = { name: 'w', kind: 'host', capabilities: () => ['deploy'], isWrite: () => true, read: () => Promise.reject(new Error('must not run')) } as unknown as LoadedProvider
    expect(await readCapability(write, 'deploy', {}, fixtureNow, refs)).toMatchObject({ state: 'unknown', reason: 'deploy on w is an action, not a read' })
  })

  it('turns a throw into unknown and scrubs references from the reason', async () => {
    const p = { name: 'x', kind: 'host', capabilities: () => ['status'], isWrite: () => false, read: () => Promise.reject(new Error('bad env:FIXTURE_TOKEN')) } as unknown as LoadedProvider
    const r = await readCapability(p, 'status', {}, fixtureNow, refs)
    expect(r.state).toBe('unknown')
    expect(r.reason).toBe('x could not read status: bad [secret]')
    expect(r.value).toBeUndefined()
  })

  it('turns an answer that is not a reading into unknown', async () => {
    const p = { name: 'x', kind: 'host', capabilities: () => ['status'], isWrite: () => false, read: async () => ({ hello: 1 }) } as unknown as LoadedProvider
    expect(await readCapability(p, 'status', {}, fixtureNow, refs)).toMatchObject({ state: 'unknown', reason: 'x gave an answer for status that is not a reading' })
  })

  it('passes a good reading through', async () => {
    const p = { name: 'x', kind: 'host', capabilities: () => ['status'], isWrite: () => false, read: async () => ok(1, fixtureNow) } as unknown as LoadedProvider
    expect(await readCapability(p, 'status', {}, fixtureNow, refs)).toEqual(ok(1, fixtureNow))
  })
})

describe('readSite', () => {
  it('reads every environment, the plan and the waiting changes from the fake providers', async () => {
    const site = singleTenantSite()
    const r = await readSite(site, [], fixtureNow)
    expect(Object.keys(r.environments)).toEqual(['dev', 'test', 'prod'])
    expect(r.environments['dev']!.status?.value).toEqual({ version: '1.5.0-dev.3', commit: 'c0ffee1' })
    expect(r.environments['dev']!.waiting?.value).toEqual({ count: 3 })
    expect(r.environments['prod']!.waiting).toBeUndefined()
    expect(r.plan?.value).toMatchObject({ next: '1.5.0' })
  })

  it('makes a failed read unknown and keeps the other reads', async () => {
    const r = await readSite(singleTenantSite({ failing: { 'meadow-notes/test/status': 'host is down' } }), [], fixtureNow)
    expect(r.environments['test']!.status).toMatchObject({ state: 'unknown' })
    expect(r.environments['test']!.status!.reason).toContain('host is down')
    expect(r.environments['test']!.status!.value).toBeUndefined()
    expect(r.environments['dev']!.status!.state).toBe('ok')
    expect(r.environments['test']!.ci!.state).toBe('ok')
  })

  it('makes a provider that answers with garbage unknown', async () => {
    const r = await readSite(singleTenantSite({ garbage: ['meadow-notes/dev/ci'] }), [], fixtureNow)
    expect(r.environments['dev']!.ci).toMatchObject({ state: 'unknown' })
  })

  it('reads each tenant health path on each environment', async () => {
    const site = multiTenantSite()
    const r = await readSite(site, [{ slug: 'harbor', healthPath: '/api/health' }, { slug: 'orchard', healthPath: '/tenants/orchard/health' }], fixtureNow)
    expect(r.environments['dev']!.tenantHealth!['orchard']!.value).toMatchObject({ up: true })
    expect(r.environments['prod']!.tenantHealth!['orchard']!.value).toMatchObject({ up: false })
  })

  it('says unknown for tenant health when the environment has no health address', async () => {
    const site = multiTenantSite()
    delete site.environments[0]!.health
    const r = await readSite(site, [{ slug: 'harbor', healthPath: '/api/health' }], fixtureNow)
    expect(r.environments['dev']!.tenantHealth!['harbor']).toMatchObject({ state: 'unknown', reason: 'no health address is configured' })
  })

  it('has unknown for a provider that does not offer a read', async () => {
    const site = singleTenantSite()
    site.plan = { ...site.plan!, capabilities: () => ['other'] }
    const r = await readSite(site, [], fixtureNow)
    expect(r.plan).toMatchObject({ state: 'unknown', reason: 'fake-plan does not offer releasePlan' })
  })
})

describe('what readSite asks for', () => {
  it('tells the host which branch each environment is', async () => {
    const site = singleTenantSite()
    const asked: string[] = []
    for (const env of site.environments) {
      const host = env.host
      env.host = {
        ...host,
        read: (name: string, input?: unknown) => {
          if (name !== 'health') asked.push(`${env.name} ${name} ${(input as { branch?: string } | undefined)?.branch}`)
          return host.read(name, input)
        },
      }
    }
    await readSite(site, [], fixtureNow)
    expect(asked.sort()).toEqual(['dev lastDeploy dev', 'dev status dev', 'prod lastDeploy prod', 'prod status prod', 'test lastDeploy test', 'test status test'])
  })

  it('reads migrations from the Payload provider and puts them in the snapshot', async () => {
    const status = { migrations: [{ name: '20260105_101500_add_ponds', ran: false }], pending: ['20260105_101500_add_ponds'] }
    const payload = defineProvider<null>({
      name: 'fake-payload',
      kind: 'payload',
      settings: { parse: () => null },
      can: { migrateStatus: async () => check('1 migration is waiting to run', status, fixtureNow) },
    }).load({}, { env: {} })
    const config = validateConfig({ sites: [{ ...singleTenantSite(), payload, readMigrations: true }] })
    const snapshot = buildSnapshot(config, { 'meadow-notes': await readSite(config.sites[0]!, [], fixtureNow) }, fixtureNow)
    expect(snapshot.sites[0]!.migrations).toMatchObject({ state: 'check', value: status })
  })

  it('never asks the Payload provider for migrations unless the site sets readMigrations', async () => {
    let asked = 0
    const payload = defineProvider<null>({
      name: 'fake-payload',
      kind: 'payload',
      settings: { parse: () => null },
      can: {
        migrateStatus: async () => {
          asked += 1
          return check('1 migration is waiting to run', { migrations: [], pending: [] }, fixtureNow)
        },
      },
    }).load({}, { env: {} })
    for (const extra of [{}, { readMigrations: false }]) {
      const config = validateConfig({ sites: [{ ...singleTenantSite(), payload, ...extra }] })
      const readings = await readSite(config.sites[0]!, [], fixtureNow)
      expect(readings.migrations).toBeUndefined()
      const snapshot = buildSnapshot(config, { 'meadow-notes': readings }, fixtureNow)
      expect(snapshot.sites[0]!.migrations).toMatchObject({ state: 'unknown', reason: 'migrations are not read unless the site sets readMigrations' })
    }
    expect(asked).toBe(0)
    const on = validateConfig({ sites: [{ ...singleTenantSite(), payload, readMigrations: true }] })
    await readSite(on.sites[0]!, [], fixtureNow)
    expect(asked).toBe(1)
  })

  it('refuses a readMigrations that is not true or false, or that has no Payload provider', () => {
    expect(() => validateConfig({ sites: [{ ...singleTenantSite(), readMigrations: 'yes' }] })).toThrow(/readMigrations must be true or false/)
    expect(() => validateConfig({ sites: [{ ...singleTenantSite(), readMigrations: true }] })).toThrow(/readMigrations needs a payload provider/)
  })

  it('says unknown for migrations without a Payload provider', async () => {
    const config = validateConfig({ sites: [singleTenantSite()] })
    const snapshot = buildSnapshot(config, { 'meadow-notes': await readSite(config.sites[0]!, [], fixtureNow) }, fixtureNow)
    expect(snapshot.sites[0]!.migrations).toMatchObject({ state: 'unknown', reason: 'no Payload provider is configured' })
  })
})

describe('a provider that leaks', () => {
  it('cannot get a secret value into a snapshot through an ok or check reading', async () => {
    const TOKEN = 'tok-leaky-0987654321'
    const leaky = defineProvider<null>({
      name: 'leaky-host',
      kind: 'host',
      settings: { parse: () => null },
      can: {
        status: async (ctx) => ok({ version: await ctx.secrets.resolve('env:LEAKY'), commit: 'abc1234' }, fixtureNow),
        lastDeploy: async (ctx) => check(`token ${await ctx.secrets.resolve('env:LEAKY')} is old`, { at: 'x', state: 'ready' }, fixtureNow),
      },
    }).load({}, { env: { LEAKY: TOKEN } })
    const site = singleTenantSite()
    for (const env of site.environments) env.host = leaky
    const config = validateConfig({ sites: [site] })
    const snapshot = buildSnapshot(config, { [site.name]: await readSite(config.sites[0]!, [], fixtureNow) }, fixtureNow)
    expect(snapshot.sites[0]!.environments[0]!.version.value).toBe('[secret]')
    expect(JSON.stringify(snapshot)).not.toContain(TOKEN)
  })
})

describe('a provider object that misbehaves', () => {
  it('turns a throw from capabilities or isWrite into unknown', async () => {
    const boom = () => {
      throw new Error('boom')
    }
    for (const p of [{ capabilities: boom, isWrite: () => false }, { capabilities: () => ['status'], isWrite: boom }]) {
      const provider = { name: 'x', kind: 'host', read: async () => ok(1), ...p } as unknown as LoadedProvider
      expect(await readCapability(provider, 'status', {}, fixtureNow, refs)).toMatchObject({ state: 'unknown' })
    }
  })
})
