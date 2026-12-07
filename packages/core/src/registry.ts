import type { LoadedProvider, ProviderKind } from '@extantape/parity-provider-kit'
import type { ResolvedConfig } from './types.js'

export interface RegisteredProvider {
  site: string
  // source, payload, plan, host or db.
  role: string
  environment?: string
  provider: LoadedProvider
}

export interface Registry {
  all(): RegisteredProvider[]
  forSite(site: string): RegisteredProvider[]
  byKind(kind: ProviderKind): RegisteredProvider[]
}

// Collects the providers the config passed in. Core imports none of them by name.
export function createRegistry(config: ResolvedConfig): Registry {
  const entries: RegisteredProvider[] = []
  for (const site of config.sites) {
    entries.push({ site: site.name, role: 'source', provider: site.source })
    if (site.payload) entries.push({ site: site.name, role: 'payload', provider: site.payload })
    if (site.plan) entries.push({ site: site.name, role: 'plan', provider: site.plan })
    for (const env of site.environments) {
      entries.push({ site: site.name, role: 'host', environment: env.name, provider: env.host })
      if (env.db) entries.push({ site: site.name, role: 'db', environment: env.name, provider: env.db })
    }
  }
  return {
    all: () => [...entries],
    forSite: (site) => entries.filter((e) => e.site === site),
    byKind: (kind) => entries.filter((e) => e.provider.kind === kind),
  }
}
