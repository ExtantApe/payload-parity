import { unknown, type Reading } from '@extantape/parity-provider-kit'
import { referencesIn, scrub } from './secrets.js'
import type { ReleaseMode, ResolvedConfig, SiteConfig, TenantEntry } from './types.js'

// What core asks providers for. A provider offers only what it supports. Anything missing
// becomes an unknown reading that says so.
export const CAPABILITIES = {
  host: { status: 'status', lastDeploy: 'lastDeploy', health: 'health' },
  source: { ci: 'ci', compare: 'compare' },
  plan: { releasePlan: 'releasePlan' },
  payload: { migrateStatus: 'migrateStatus' },
} as const

// A host leaves out what it does not know.
export interface VersionInfo { version?: string; commit?: string }
export interface MigrationsInfo { migrations: { name: string; ran: boolean }[]; pending: string[] }
export interface DeployInfo { at: string; state: string; id?: string }
export interface CiInfo { state: string; url?: string }
export interface HealthInfo { up: boolean; statusCode?: number; ms?: number }
export interface WaitingInfo { count: number }
export interface ReleasePlanInfo { current?: string; next?: string; history?: string[] }

// The raw readings for one environment, as the reader or a recorded fixture gives them.
export interface EnvironmentReadings {
  status?: Reading<VersionInfo>
  lastDeploy?: Reading<DeployInfo>
  ci?: Reading<CiInfo>
  health?: Reading<HealthInfo>
  // Commits on this environment's branch that the next environment's branch does not have yet.
  waiting?: Reading<WaitingInfo>
  tenantHealth?: Record<string, Reading<HealthInfo>>
}

export interface SiteReadings {
  environments: Record<string, EnvironmentReadings>
  plan?: Reading<ReleasePlanInfo>
  migrations?: Reading<MigrationsInfo>
}

export interface TenantSnapshot extends TenantEntry {
  health: Reading<HealthInfo>
}

export interface EnvironmentSnapshot {
  name: string
  branch: string
  releaseMode: ReleaseMode
  version: Reading<string>
  commit: Reading<string>
  ci: Reading<CiInfo>
  lastDeploy: Reading<DeployInfo>
  health: Reading<HealthInfo>
  // Null for the last environment, which has nothing after it.
  waiting: Reading<WaitingInfo> | null
  tenants: TenantSnapshot[]
}

export interface VersionRow {
  environment: string
  version: string
  commit: string
}

export interface SiteSnapshot {
  name: string
  environments: EnvironmentSnapshot[]
  releasePlan: Reading<ReleasePlanInfo>
  migrations: Reading<MigrationsInfo>
  versions: VersionRow[]
}

export interface Snapshot {
  generatedAt: string
  staleAfterMs: number
  sites: SiteSnapshot[]
}

const missing = (what: string, now: Date): Reading<never> => unknown(`${what} has not been read`, now)

function ago(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s} seconds`
  const m = Math.round(s / 60)
  return m < 90 ? `${m} minutes` : `${Math.round(m / 60)} hours`
}

// Reads are stamped as they are made, so a little after the snapshot clock is normal.
const FUTURE_SLACK_MS = 60_000

// A reading older than staleAfter, or stamped in the future, is marked check. Its value stays, so the screen can still show it.
export function markStale<T>(reading: Reading<T>, now: Date, staleAfterMs: number): Reading<T> {
  if (reading.state === 'unknown' || reading.state === 'failed') return reading
  const age = now.getTime() - Date.parse(reading.readAt)
  if (Number.isNaN(age)) return { ...reading, state: 'check', reason: 'the read time is not readable' }
  const future = age < -FUTURE_SLACK_MS
  if (!future && age <= staleAfterMs) return reading
  const reason = future ? 'the read time is in the future, so check the clocks' : `last read ${ago(age)} ago`
  return { ...reading, state: 'check', reason: reading.state === 'check' && reading.reason ? `${reading.reason}. ${reason}` : reason }
}

// Replaces secret references in every piece of text inside a reading.
function scrubDeep<T>(value: T, refs: Set<string>): T {
  if (refs.size === 0) return value
  if (typeof value === 'string') return scrub(value, refs) as T
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, refs)) as T
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, refs)])) as T
  return value
}

export function referencesOfSite(site: SiteConfig): Set<string> {
  const refs = new Set<string>()
  for (const p of [site.source, site.payload, site.plan]) if (p) referencesIn(p.settings, refs)
  for (const env of site.environments) {
    referencesIn(env.host.settings, refs)
    if (env.db) referencesIn(env.db.settings, refs)
    if (env.health) referencesIn(env.health.url, refs)
  }
  return refs
}

// Pure. Same config, readings and clock always give the same snapshot.
// Why a site has no migrations reading, when the reader was not asked for one.
function noMigrations(site: SiteConfig, now: Date): Reading<MigrationsInfo> | undefined {
  if (!site.payload) return unknown('no Payload provider is configured', now)
  if (site.readMigrations !== true) return unknown('migrations are not read unless the site sets readMigrations', now)
  return undefined
}

export function buildSnapshot(
  config: ResolvedConfig,
  readings: Record<string, SiteReadings>,
  now: Date,
  tenants: Record<string, TenantEntry[]> = {},
): Snapshot {
  const sites = config.sites.map((site): SiteSnapshot => {
    const raw = readings[site.name]
    const refs = referencesOfSite(site)
    const prep = <T>(r: Reading<T> | undefined, what: string): Reading<T> =>
      scrubDeep(markStale(r ?? (missing(what, now) as Reading<T>), now, config.staleAfterMs), refs)

    const environments = site.environments.map((env, i): EnvironmentSnapshot => {
      const er = raw?.environments[env.name] ?? {}
      const status = prep(er.status, 'version')
      const derive = <K extends keyof VersionInfo>(key: K): Reading<string> => {
        if (status.value === undefined) return status.state === 'ok' ? unknown(`no ${key} was given`, now) : (status as Reading<never>)
        const value: unknown = status.value?.[key]
        if (typeof value !== 'string' || value.trim() === '') return unknown(`no ${key} was given`, now)
        return { ...status, value }
      }
      const last = i === site.environments.length - 1
      return {
        name: env.name,
        branch: env.branch,
        releaseMode: env.release?.mode ?? site.release?.mode ?? config.release.mode,
        version: derive('version'),
        commit: derive('commit'),
        ci: prep(er.ci, 'CI'),
        lastDeploy: prep(er.lastDeploy, 'the last deploy'),
        health: prep(er.health, 'health'),
        waiting: last ? null : prep(er.waiting, 'the waiting changes'),
        tenants: (tenants[site.name] ?? []).map((t) => ({ ...t, health: prep(er.tenantHealth?.[t.slug], `health for ${t.slug}`) })),
      }
    })

    const versions = environments.map((e): VersionRow => ({
      environment: e.name,
      version: e.version.value ?? 'unknown',
      commit: e.commit.value ?? 'unknown',
    }))
    return { name: site.name, environments, releasePlan: prep(raw?.plan ?? (site.plan ? undefined : unknown('no plan provider is configured', now)), 'the release plan'), migrations: prep(raw?.migrations ?? noMigrations(site, now), 'the migrations'), versions }
  })
  return { generatedAt: now.toISOString(), staleAfterMs: config.staleAfterMs, sites }
}
