import type { LoadedProvider, Reading } from '@extantape/parity-provider-kit'

export type ReleaseMode = 'manual' | 'automatic'

export interface Branding {
  name: string
  logo?: string
  colors?: Record<string, string>
}

export interface HealthCheck {
  // A secret reference such as env:DEV_URL. Core never holds the address itself.
  url: string
  // Added to the address by the provider. Defaults to the site root.
  path?: string
}

export interface TenantEntry {
  slug: string
  // A path on the tenant's own site, for example /api/health. Domains stay local.
  healthPath: string
}

export type TenantSource = { from: string } | { list: TenantEntry[] }

export interface EnvironmentConfig {
  name: string
  branch: string
  host: LoadedProvider
  db?: LoadedProvider
  health?: HealthCheck
  release?: { mode: ReleaseMode }
}

export interface SiteConfig {
  name: string
  source: LoadedProvider
  payload?: LoadedProvider
  // Off unless true. Reading migrations makes the Payload provider start Payload against the site's
  // database on every refresh, so the host has to ask for it.
  readMigrations?: boolean
  // Where the release cycle is kept, for example the plain-plan provider.
  plan?: LoadedProvider
  // In order, from dev to prod.
  environments: EnvironmentConfig[]
  tenants?: TenantSource
  release?: { mode: ReleaseMode }
}

// What a person writes in parity.config.ts.
export interface ParityConfig {
  networkHosting?: boolean
  branding?: Branding
  release?: { mode: ReleaseMode }
  // For example 30s, 5m or 1h. Defaults to 5m.
  staleAfter?: string
  sites: SiteConfig[]
}

export interface ResolvedConfig extends ParityConfig {
  branding: Branding
  release: { mode: ReleaseMode }
  staleAfter: string
  staleAfterMs: number
}

export type { LoadedProvider, Reading }
