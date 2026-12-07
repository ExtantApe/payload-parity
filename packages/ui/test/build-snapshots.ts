import { buildSnapshot, loadTenants, readSite, validateConfig, type Snapshot, type SiteReadings } from '@extantape/parity-core'
import { fixtureConfig, fixtureDir, fixtureNow } from '../../../fixtures/index.js'

// Builds a snapshot from the made-up fixtures, the way the app will: read, then build. Node only.
export async function buildFixtureSnapshot(now: Date = fixtureNow): Promise<Snapshot> {
  const config = validateConfig(fixtureConfig())
  const readings: Record<string, SiteReadings> = {}
  const tenants: Record<string, Awaited<ReturnType<typeof loadTenants>>> = {}
  for (const site of config.sites) {
    tenants[site.name] = await loadTenants(site, { baseDir: fixtureDir })
    readings[site.name] = await readSite(site, tenants[site.name]!, now)
  }
  return buildSnapshot(config, readings, now, tenants)
}

export const LATER_MS = 20 * 60 * 1000

export async function allFixtureSnapshots() {
  return {
    now: fixtureNow.toISOString(),
    fresh: await buildFixtureSnapshot(),
    later: await buildFixtureSnapshot(new Date(fixtureNow.getTime() + LATER_MS)),
  }
}
