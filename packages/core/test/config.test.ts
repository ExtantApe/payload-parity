import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, createRegistry, defineConfig, loadConfig, loadTenants, parseDuration, resolveSecret, validateConfig } from '../src/index.js'
import { fakeProviderSet, fixtureConfig, fixtureDir, fixtureSecrets, multiTenantSite, singleTenantSite } from '../../../fixtures/index.js'

const problemsOf = (input: unknown): string[] => {
  try {
    validateConfig(input)
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError)
    return (e as ConfigError).problems
  }
  return []
}

describe('validateConfig', () => {
  it('accepts the fixture config and fills in defaults', () => {
    const c = validateConfig(defineConfig({ sites: [singleTenantSite()] }))
    expect(c.staleAfter).toBe('5m')
    expect(c.staleAfterMs).toBe(300_000)
    expect(c.release.mode).toBe('manual')
    expect(c.branding.name).toBe('Parity')
  })

  it('reads staleAfter in seconds, minutes and hours and refuses anything else', () => {
    expect(parseDuration('30s')).toBe(30_000)
    expect(parseDuration('1h')).toBe(3_600_000)
    for (const bad of ['5', '0m', '5 minutes', '-1m', 5, undefined]) expect(parseDuration(bad)).toBeUndefined()
    expect(problemsOf({ ...fixtureConfig(), staleAfter: 'soon' })).toEqual(['staleAfter must be a number and a unit, such as 30s, 5m or 1h'])
  })

  it('reports every problem at once, each with its place', () => {
    const p = fakeProviderSet()
    const host = p.host.load({ site: 'x', env: 'dev', token: 'env:FIXTURE_TOKEN' }, fixtureSecrets)
    const problems = problemsOf({
      release: { mode: 'sometimes' },
      sites: [
        { name: 'a', source: host, environments: [] },
        { name: 'a', source: {}, environments: [{ name: 'dev', branch: '', host: {} }, { name: 'dev', branch: 'dev', host: p.source.load({ site: 'x' }) }] },
      ],
    })
    expect(problems).toEqual(
      expect.arrayContaining([
        'release.mode must be manual or automatic',
        'sites[0].source must be a source provider, and fake-host is a host provider',
        'sites[0].environments must be a list with at least one environment, in order from dev to prod',
        'sites[1].name is used by an earlier site',
        'sites[1].source must be a provider, made by calling a provider package with its settings',
        'sites[1].environments[0].branch is required',
        'sites[1].environments[0].host must be a provider, made by calling a provider package with its settings',
        'sites[1].environments[1].name is used by an earlier environment',
        'sites[1].environments[1].host must be a host provider, and fake-source is a source provider',
      ]),
    )
    expect(problems.length).toBe(9)
  })

  it('refuses no sites, a non-object config and a missing branding name', () => {
    expect(problemsOf(undefined)).toEqual(['the config must be an object, as given to defineConfig'])
    expect(problemsOf({ sites: [] })).toEqual(['sites must be a list with at least one site'])
    expect(problemsOf({ ...fixtureConfig(), branding: { logo: './x.svg' } })).toEqual(['branding.name is required when branding is set'])
  })

  it('refuses a raw address or value where a secret reference belongs, without repeating it', () => {
    const site = singleTenantSite()
    const raw = 'http://10.1.2.3:9999/very-secret'
    site.environments[0]!.health = { url: raw }
    const problems = problemsOf({ sites: [site] })
    expect(problems).toEqual(['sites[0].environments[0].health.url must be a reference such as env:NAME or keychain:NAME, never the address itself'])
    expect(JSON.stringify(problems)).not.toContain('10.1.2.3')
  })

  it('does not repeat a secret reference in any problem', () => {
    const site = singleTenantSite()
    site.environments[1]!.health = { url: 'env:MEADOW_TEST_URL', path: 'no-slash' }
    site.environments[0]!.branch = ''
    const text = JSON.stringify(problemsOf({ release: { mode: 'x' }, sites: [site] }))
    expect(text).not.toMatch(/MEADOW|FIXTURE_TOKEN|env:|keychain:/)
  })

  it('checks per-site and per-environment release modes', () => {
    const site = { ...singleTenantSite(), release: { mode: 'auto' } }
    expect(problemsOf({ sites: [site] })).toEqual(['sites[0].release.mode must be manual or automatic'])
  })

  it('checks inline tenants and the local tenant source', () => {
    const base = multiTenantSite()
    const bad = (tenants: unknown) => problemsOf({ sites: [{ ...base, tenants }] })
    expect(bad({ from: 'https://example.invalid/t.json' })).toEqual(['sites[0].tenants.from must be local: and a file path, such as local:tenants.json'])
    expect(bad({ list: [{ slug: 'Bad Slug', healthPath: 'nope' }] })).toEqual([
      'sites[0].tenants.list[0].slug must be lowercase letters, numbers and hyphens',
      'sites[0].tenants.list[0].healthPath must be a path that starts with a slash',
    ])
    expect(bad({ list: [{ slug: 'a', healthPath: '//host.invalid/x' }, { slug: 'a', healthPath: '/ok' }] })).toEqual([
      'sites[0].tenants.list[0].healthPath must be a path only, because domains stay local',
      'sites[0].tenants.list[1].slug is used by an earlier tenant',
    ])
    expect(bad('all')).toEqual(['sites[0].tenants must be { from } or { list }'])
  })
})

describe('loadConfig', () => {
  const made: string[] = []
  afterEach(async () => {
    for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('takes a plain object', async () => {
    expect((await loadConfig(fixtureConfig())).sites).toHaveLength(2)
  })

  it('loads a config file that exports a default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'parity-core-'))
    made.push(dir)
    const file = join(dir, 'parity.config.mjs')
    await writeFile(file, 'export default { sites: [] }\n')
    await expect(loadConfig(file)).rejects.toThrow('sites must be a list with at least one site')
    const second = join(dir, 'other.config.mjs')
    await writeFile(second, 'export const nothing = 1\n')
    await expect(loadConfig(second)).rejects.toThrow('must export the config as its default')
  })

  it('says plainly when the file is missing, without printing its error', async () => {
    const err = await loadConfig(join(tmpdir(), 'parity-core-no-such-file.mjs')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConfigError)
    expect((err as ConfigError).message).toContain('could not be loaded')
  })
})

describe('tenants', () => {
  it('reads the local tenant file', async () => {
    const list = await loadTenants(multiTenantSite(), { baseDir: fixtureDir })
    expect(list).toEqual([
      { slug: 'harbor', healthPath: '/api/health' },
      { slug: 'orchard', healthPath: '/tenants/orchard/health' },
    ])
  })

  it('gives an empty list for a site with no tenants', async () => {
    expect(await loadTenants(singleTenantSite(), { baseDir: fixtureDir })).toEqual([])
  })

  it('refuses an unreadable, invalid or wrongly shaped file', async () => {
    const site = multiTenantSite()
    await expect(loadTenants(site, { baseDir: fixtureDir, readText: async () => Promise.reject(new Error('disk')) })).rejects.toThrow('could not be read')
    await expect(loadTenants(site, { baseDir: fixtureDir, readText: async () => '{oops' })).rejects.toThrow('not valid JSON')
    await expect(loadTenants(site, { baseDir: fixtureDir, readText: async () => '{"a":1}' })).rejects.toThrow('must hold a list')
    await expect(loadTenants(site, { baseDir: fixtureDir, readText: async () => '[{"slug":"x","healthPath":"//a.invalid/h"}]' })).rejects.toThrow('path only')
  })
})

describe('registry and secrets', () => {
  it('collects the providers the config passed in, by site and by kind', () => {
    const registry = createRegistry(validateConfig(fixtureConfig()))
    expect(registry.forSite('harbor-and-pine').map((e) => `${e.role}:${e.provider.name}`)).toEqual(['source:fake-source', 'host:fake-host', 'host:fake-host'])
    expect(registry.byKind('database')).toHaveLength(1)
    expect(registry.byKind('plan').map((e) => e.site)).toEqual(['meadow-notes'])
    expect(registry.all()).toHaveLength(9)
  })

  it('resolves a reference only when asked, and keeps nothing', async () => {
    const env: Record<string, string | undefined> = { MEADOW_DEV_URL: 'http://127.0.0.1:4101' }
    expect(await resolveSecret('env:MEADOW_DEV_URL', { env })).toBe('http://127.0.0.1:4101')
    env.MEADOW_DEV_URL = 'http://127.0.0.1:4999'
    expect(await resolveSecret('env:MEADOW_DEV_URL', { env })).toBe('http://127.0.0.1:4999')
    await expect(resolveSecret('env:NOT_SET', { env })).rejects.toThrow('is not available')
    await expect(resolveSecret('http://127.0.0.1:4101', { env })).rejects.toThrow('never the value itself')
  })

  it('core source files import no provider package by name', async () => {
    const { readdir, readFile } = await import('node:fs/promises')
    const dir = new URL('../src/', import.meta.url)
    for (const f of await readdir(dir)) {
      const src = await readFile(new URL(f, dir), 'utf8')
      const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string).filter((s) => !s.startsWith('.') && !s.startsWith('node:'))
      expect(imports.filter((s) => s !== '@extantape/parity-provider-kit'), f).toEqual([])
    }
  })
})

describe('a TypeScript config file', () => {
  const file = fileURLToPath(new URL('./fixtures/parity.config.ts', import.meta.url))

  it('loads and validates', async () => {
    expect((await loadConfig(file)).sites[0]!.name).toBe('meadow-notes')
  })

  it('is loadable by Node itself, which strips the types', async () => {
    const script = `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); process.stdout.write(m.default.sites[0].name)`
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script])
    expect(stdout).toBe('meadow-notes')
  })

  it('keeps the message from a config or settings error thrown while loading, and no other', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'parity-load-'))
    try {
      for (const [i, name] of ['ConfigError', 'ProviderSettingsError'].entries()) {
        const path = join(dir, `throws-${i}.mjs`)
        await writeFile(path, `throw Object.assign(new Error('token must be a reference'), { name: '${name}' })`)
        await expect(loadConfig(path)).rejects.toThrow('token must be a reference')
      }
      const other = join(dir, 'other.mjs')
      await writeFile(other, `throw new Error('private detail')`)
      await expect(loadConfig(other)).rejects.not.toThrow('private detail')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
