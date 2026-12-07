import { check, failed, ok, unknown } from '@extantape/parity-provider-kit'
import { describe, expect, it } from 'vitest'
import { buildSnapshot, loadTenants, markStale, readSite, validateConfig, type SiteReadings } from '../src/index.js'
import { fixtureConfig, fixtureDir, fixtureNow, fixtureSecrets, singleTenantSite } from '../../../fixtures/index.js'

async function readAll(opts = {}, now = fixtureNow) {
  const config = validateConfig(fixtureConfig(opts))
  const readings: Record<string, SiteReadings> = {}
  const tenants: Record<string, Awaited<ReturnType<typeof loadTenants>>> = {}
  for (const site of config.sites) {
    tenants[site.name] = await loadTenants(site, { baseDir: fixtureDir })
    readings[site.name] = await readSite(site, tenants[site.name]!, now)
  }
  return { config, snapshot: buildSnapshot(config, readings, now, tenants), readings }
}

describe('snapshot of the single-tenant fixture', () => {
  it('lists environments in config order with version and commit', async () => {
    const { snapshot } = await readAll()
    const site = snapshot.sites[0]!
    expect(site.environments.map((e) => e.name)).toEqual(['dev', 'test', 'prod'])
    expect(site.environments.map((e) => e.version.value)).toEqual(['1.5.0-dev.3', '1.4.2', '1.4.1'])
    expect(site.environments.map((e) => e.commit.value)).toEqual(['c0ffee1', 'b17e5a2', 'a9d3f00'])
    expect(site.versions).toEqual([
      { environment: 'dev', version: '1.5.0-dev.3', commit: 'c0ffee1' },
      { environment: 'test', version: '1.4.2', commit: 'b17e5a2' },
      { environment: 'prod', version: '1.4.1', commit: 'a9d3f00' },
    ])
  })

  it('keeps the order the config gives, even when the readings arrive in another order', async () => {
    const { config, readings } = await readAll()
    const r = readings['meadow-notes']!
    const shuffled: SiteReadings = { ...r, environments: Object.fromEntries(Object.entries(r.environments).reverse()) }
    const snap = buildSnapshot(config, { 'meadow-notes': shuffled }, fixtureNow)
    expect(snap.sites[0]!.environments.map((e) => e.name)).toEqual(['dev', 'test', 'prod'])
  })

  it('counts the changes waiting for the next environment, and none after the last', async () => {
    const { snapshot } = await readAll()
    const env = snapshot.sites[0]!.environments
    expect(env[0]!.waiting?.value).toEqual({ count: 3 })
    expect(env[1]!.waiting?.value).toEqual({ count: 1 })
    expect(env[2]!.waiting).toBeNull()
  })

  it('carries CI, last deploy, health and the release plan', async () => {
    const { snapshot } = await readAll()
    const site = snapshot.sites[0]!
    expect(site.environments[0]!.ci.value).toEqual({ state: 'passing' })
    expect(site.environments[1]!.lastDeploy.value).toMatchObject({ id: 'dpl-test-17', state: 'ready' })
    expect(site.environments[0]!.health.value).toMatchObject({ up: true, statusCode: 200 })
    expect(site.releasePlan.value).toEqual({ current: '1.4.2', next: '1.5.0', history: ['1.4.1', '1.4.0'] })
  })

  it('shows unknown with a reason where nothing can be read', async () => {
    const { snapshot } = await readAll()
    const test = snapshot.sites[0]!.environments[1]!
    expect(test.health).toMatchObject({ state: 'unknown', reason: 'no health address is configured' })
    expect(test.health.value).toBeUndefined()
  })

  it('marks a reading older than staleAfter as check and keeps its value', async () => {
    const { snapshot } = await readAll()
    const prod = snapshot.sites[0]!.environments[2]!
    expect(prod.version).toMatchObject({ state: 'check', value: '1.4.1' })
    expect(prod.version.reason).toBe('last read 12 minutes ago')
    expect(snapshot.sites[0]!.environments[0]!.version.state).toBe('ok')
  })

  it('moves the line with staleAfter', async () => {
    const config = validateConfig({ ...fixtureConfig(), staleAfter: '15m' })
    const readings = { 'meadow-notes': await readSite(config.sites[0]!, [], fixtureNow) }
    expect(buildSnapshot(config, readings, fixtureNow).sites[0]!.environments[2]!.version.state).toBe('ok')
  })

  it('is stale only once the reading is older than the limit', () => {
    const at = new Date('2026-01-15T12:00:00.000Z')
    const r = ok('x', new Date('2026-01-15T11:55:00.000Z'))
    expect(markStale(r, at, 300_000).state).toBe('ok')
    expect(markStale(r, new Date(at.getTime() + 1), 300_000).state).toBe('check')
  })

  it('leaves unknown and failed readings alone, and keeps an existing check reason', () => {
    const old = new Date('2026-01-15T11:00:00.000Z')
    const now = fixtureNow
    expect(markStale(unknown('no answer', old), now, 1000).reason).toBe('no answer')
    expect(markStale(failed('refused', old), now, 1000).state).toBe('failed')
    const c = markStale(check('half there', 1, old), now, 1000)
    expect(c.reason).toBe('half there. last read 60 minutes ago')
    expect(markStale({ ...ok(1), readAt: 'not a time' }, now, 1000).state).toBe('check')
  })

  it('shows the release mode as set by environment, then site, then config', async () => {
    const { snapshot } = await readAll()
    expect(snapshot.sites[0]!.environments.map((e) => e.releaseMode)).toEqual(['manual', 'manual', 'manual'])
    expect(snapshot.sites[1]!.environments.map((e) => e.releaseMode)).toEqual(['manual', 'automatic'])
    const site = { ...singleTenantSite(), release: { mode: 'automatic' as const } }
    const config = validateConfig({ sites: [site] })
    expect(buildSnapshot(config, {}, fixtureNow).sites[0]!.environments.map((e) => e.releaseMode)).toEqual(['automatic', 'automatic', 'manual'])
  })

  it('is a pure function of its inputs', async () => {
    const { config, readings } = await readAll()
    expect(buildSnapshot(config, readings, fixtureNow)).toEqual(buildSnapshot(config, readings, fixtureNow))
  })

  it('says unknown for everything when no readings were made', () => {
    const config = validateConfig(fixtureConfig())
    const snap = buildSnapshot(config, {}, fixtureNow)
    const e = snap.sites[0]!.environments[0]!
    for (const r of [e.version, e.commit, e.ci, e.lastDeploy, e.health]) expect(r.state).toBe('unknown')
    expect(e.version.reason).toBe('version has not been read')
    expect(snap.sites[0]!.versions[0]).toEqual({ environment: 'dev', version: 'unknown', commit: 'unknown' })
    expect(snap.sites[1]!.releasePlan.reason).toBe('no plan provider is configured')
  })
})

describe('snapshot of the multi-tenant fixture', () => {
  it('lists each tenant with its slug, health path and health reading per environment', async () => {
    const { snapshot } = await readAll()
    const [dev, prod] = snapshot.sites[1]!.environments
    expect(dev!.tenants.map((t) => [t.slug, t.healthPath, t.health.state])).toEqual([
      ['harbor', '/api/health', 'ok'],
      ['orchard', '/tenants/orchard/health', 'ok'],
    ])
    expect(prod!.tenants.find((t) => t.slug === 'orchard')!.health.value).toMatchObject({ up: false, statusCode: 503 })
  })

  it('gives no tenants for the single-tenant site', async () => {
    const { snapshot } = await readAll()
    for (const e of snapshot.sites[0]!.environments) expect(e.tenants).toEqual([])
  })

  it('shows a tenant with no recorded health as unknown, not up', async () => {
    const { config, readings } = await readAll()
    const r = structuredClone(readings['harbor-and-pine']!)
    delete r.environments['prod']!.tenantHealth!['orchard']
    const snap = buildSnapshot(config, { 'harbor-and-pine': r }, fixtureNow, { 'harbor-and-pine': [{ slug: 'orchard', healthPath: '/x' }] })
    expect(snap.sites[1]!.environments[1]!.tenants[0]!.health).toMatchObject({ state: 'unknown', reason: 'health for orchard has not been read' })
  })

  it('keeps the waiting count off the last environment', async () => {
    const { snapshot } = await readAll()
    expect(snapshot.sites[1]!.environments.map((e) => e.waiting?.value ?? null)).toEqual([{ count: 0 }, null])
  })
})

describe('secret references stay out of the snapshot', () => {
  const secretWords = ['env:', 'keychain:', 'FIXTURE_TOKEN', 'MEADOW_', 'HARBOR_', ...Object.values(fixtureSecrets.env)]

  it('never shows a reference or a value, even when a provider repeats them in a failure', async () => {
    const leaky = {
      'meadow-notes/dev/status': 'could not log in with env:FIXTURE_TOKEN',
      'meadow-notes/dev/lastDeploy': `refused for ${fixtureSecrets.env.FIXTURE_TOKEN}`,
      'harbor-and-pine/prod/health/api/health': 'no route to env:HARBOR_PROD_URL',
    }
    const { snapshot } = await readAll({ failing: leaky })
    const text = JSON.stringify(snapshot)
    for (const word of secretWords) expect(text, word).not.toContain(word)
    expect(snapshot.sites[0]!.environments[0]!.version.state).toBe('unknown')
    expect(text).toContain('[secret]')
  })

  it('removes references from readings passed straight to buildSnapshot', async () => {
    const config = validateConfig(fixtureConfig())
    const readings: Record<string, SiteReadings> = {
      'meadow-notes': { environments: { dev: { status: unknown('bad token env:FIXTURE_TOKEN', fixtureNow) } } },
    }
    expect(JSON.stringify(buildSnapshot(config, readings, fixtureNow))).not.toContain('FIXTURE_TOKEN')
  })

  it('carries no health address, only the path', async () => {
    const { snapshot } = await readAll()
    const text = JSON.stringify(snapshot)
    expect(text).not.toMatch(/127\.0\.0\.1|localhost|:42\d\d|:41\d\d/)
  })
})

describe('readings that cannot be trusted as they are', () => {
  const dev = (status: unknown) => {
    const config = validateConfig({ sites: [singleTenantSite()] })
    const name = config.sites[0]!.name
    return buildSnapshot(config, { [name]: { environments: { dev: { status } } } } as never, fixtureNow).sites[0]!.environments[0]!
  }

  it('says unknown when an ok status has no version or no commit', () => {
    const noCommit = dev(ok({ version: '1.0.0' }, fixtureNow))
    expect(noCommit.version.value).toBe('1.0.0')
    expect(noCommit.commit).toMatchObject({ state: 'unknown', reason: 'no commit was given' })
    expect(noCommit.commit.value).toBeUndefined()
    expect(dev(ok({ version: '', commit: 'abc1234' }, fixtureNow)).version.state).toBe('unknown')
    expect(dev(ok(null, fixtureNow)).version.state).toBe('unknown')
  })

  it('marks a reading stamped in the future as check, allowing a little drift', () => {
    const later = (ms: number) => markStale(ok(1, new Date(fixtureNow.getTime() + ms)), fixtureNow, 300_000)
    expect(later(30_000).state).toBe('ok')
    expect(later(3_600_000)).toMatchObject({ state: 'check', reason: 'the read time is in the future, so check the clocks' })
  })
})
