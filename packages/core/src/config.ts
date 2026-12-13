import { isSecretRef, type LoadedProvider, type ProviderKind } from '@extantape/parity-provider-kit'
import { DEFAULT_STALE_AFTER, parseDuration } from './duration.js'
import { ConfigError } from './errors.js'
import type { ParityConfig, ReleaseMode, ResolvedConfig } from './types.js'

// Gives a config its types, the way buildConfig does in Payload. Validation happens in loadConfig.
export const defineConfig = (config: ParityConfig): ParityConfig => config

const MODES: ReleaseMode[] = ['manual', 'automatic']
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

export const looksLikeProvider = (v: unknown): v is LoadedProvider =>
  isObject(v) && typeof v.name === 'string' && typeof v.kind === 'string' && typeof v.read === 'function' && typeof v.capabilities === 'function' && typeof v.isWrite === 'function'

function checkMode(value: unknown, where: string, problems: string[]): void {
  if (value === undefined) return
  const mode = isObject(value) ? value.mode : undefined
  if (!MODES.includes(mode as ReleaseMode)) problems.push(`${where}.mode must be manual or automatic`)
}

function checkProvider(value: unknown, kind: ProviderKind, where: string, problems: string[]): void {
  if (!looksLikeProvider(value)) problems.push(`${where} must be a provider, made by calling a provider package with its settings`)
  else if (value.kind !== kind) problems.push(`${where} must be a ${kind} provider, and ${value.name} is a ${value.kind} provider`)
}

// Checks the whole config and reports every problem at once. Returns it with its defaults filled in.
export function validateConfig(input: unknown): ResolvedConfig {
  const problems: string[] = []
  if (!isObject(input)) throw new ConfigError(['the config must be an object, as given to defineConfig'])

  let staleAfter = DEFAULT_STALE_AFTER
  if (input.staleAfter !== undefined) {
    if (parseDuration(input.staleAfter) === undefined) problems.push('staleAfter must be a number and a unit, such as 30s, 5m or 1h')
    else staleAfter = input.staleAfter as string
  }
  checkMode(input.release, 'release', problems)
  if (input.networkHosting !== undefined && typeof input.networkHosting !== 'boolean')
    problems.push('networkHosting must be true or false')

  let branding = { name: 'Parity' } as ResolvedConfig['branding']
  if (input.branding !== undefined) {
    if (!isObject(input.branding) || !isText(input.branding.name)) problems.push('branding.name is required when branding is set')
    else branding = input.branding as unknown as ResolvedConfig['branding']
  }

  if (!Array.isArray(input.sites) || input.sites.length === 0) problems.push('sites must be a list with at least one site')
  else {
    const siteNames = new Set<string>()
    input.sites.forEach((site: unknown, i: number) => {
      const at = `sites[${i}]`
      if (!isObject(site)) return void problems.push(`${at} must be an object`)
      if (!isText(site.name)) problems.push(`${at}.name is required`)
      else if (siteNames.has(site.name)) problems.push(`${at}.name is used by an earlier site`)
      else siteNames.add(site.name)
      checkProvider(site.source, 'source', `${at}.source`, problems)
      if (site.payload !== undefined) checkProvider(site.payload, 'payload', `${at}.payload`, problems)
      if (site.plan !== undefined) checkProvider(site.plan, 'plan', `${at}.plan`, problems)
      if (site.readMigrations !== undefined && typeof site.readMigrations !== 'boolean') problems.push(`${at}.readMigrations must be true or false`)
      else if (site.readMigrations === true && site.payload === undefined) problems.push(`${at}.readMigrations needs a payload provider on the site`)
      checkMode(site.release, `${at}.release`, problems)
      checkTenants(site.tenants, `${at}.tenants`, problems)

      if (!Array.isArray(site.environments) || site.environments.length === 0)
        return void problems.push(`${at}.environments must be a list with at least one environment, in order from dev to prod`)
      const envNames = new Set<string>()
      site.environments.forEach((env: unknown, j: number) => {
        const ea = `${at}.environments[${j}]`
        if (!isObject(env)) return void problems.push(`${ea} must be an object`)
        if (!isText(env.name)) problems.push(`${ea}.name is required`)
        else if (envNames.has(env.name)) problems.push(`${ea}.name is used by an earlier environment`)
        else envNames.add(env.name)
        if (!isText(env.branch)) problems.push(`${ea}.branch is required`)
        checkProvider(env.host, 'host', `${ea}.host`, problems)
        if (env.db !== undefined) checkProvider(env.db, 'database', `${ea}.db`, problems)
        checkMode(env.release, `${ea}.release`, problems)
        if (env.health !== undefined) {
          if (!isObject(env.health)) problems.push(`${ea}.health must be an object with a url`)
          else {
            if (!isSecretRef(env.health.url)) problems.push(`${ea}.health.url must be a reference such as env:NAME or keychain:NAME, never the address itself`)
            if (env.health.path !== undefined && !(typeof env.health.path === 'string' && env.health.path.startsWith('/')))
              problems.push(`${ea}.health.path must start with a slash`)
          }
        }
      })
    })
  }

  if (problems.length > 0) throw new ConfigError(problems)
  return {
    ...(input as unknown as ParityConfig),
    branding,
    release: (input.release as ResolvedConfig['release'] | undefined) ?? { mode: 'manual' },
    staleAfter,
    staleAfterMs: parseDuration(staleAfter) as number,
  }
}

function checkTenants(value: unknown, where: string, problems: string[]): void {
  if (value === undefined) return
  if (!isObject(value)) return void problems.push(`${where} must be { from } or { list }`)
  if ('from' in value) {
    if (!isText(value.from) || !/^local:\S+$/.test(value.from)) problems.push(`${where}.from must be local: and a file path, such as local:tenants.json`)
    return
  }
  if (!Array.isArray(value.list)) return void problems.push(`${where} must be { from } or { list }`)
  checkTenantList(value.list, `${where}.list`, problems)
}

export function checkTenantList(list: unknown[], where: string, problems: string[]): void {
  const slugs = new Set<string>()
  list.forEach((t, i) => {
    const at = `${where}[${i}]`
    if (!isObject(t)) return void problems.push(`${at} must be an object with a slug and a healthPath`)
    if (!isText(t.slug) || !/^[a-z0-9][a-z0-9-]*$/.test(t.slug)) problems.push(`${at}.slug must be lowercase letters, numbers and hyphens`)
    else if (slugs.has(t.slug)) problems.push(`${at}.slug is used by an earlier tenant`)
    else slugs.add(t.slug)
    if (typeof t.healthPath !== 'string' || !t.healthPath.startsWith('/')) problems.push(`${at}.healthPath must be a path that starts with a slash`)
    else if (t.healthPath.startsWith('//') || t.healthPath.includes('://')) problems.push(`${at}.healthPath must be a path only, because domains stay local`)
  })
}
