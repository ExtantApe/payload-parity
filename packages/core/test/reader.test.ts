import { ok, type LoadedProvider } from '@extantape/parity-provider-kit'
import { describe, expect, it } from 'vitest'
import { readCapability, readSite } from '../src/index.js'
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
