import { isReading, unknown, type LoadedProvider, type Reading } from '@extantape/parity-provider-kit'
import { referencesOfSite, CAPABILITIES, type EnvironmentReadings, type MigrationsInfo, type ReleasePlanInfo, type SiteReadings, type WaitingInfo } from './snapshot.js'
import { scrub } from './secrets.js'
import type { SiteConfig, TenantEntry } from './types.js'

// Asks one provider for one capability. Never throws. Anything that cannot be read becomes an
// unknown reading with a reason, and secret references are removed from that reason.
export async function readCapability<T>(
  provider: LoadedProvider | undefined,
  capability: string,
  input: unknown,
  now: Date,
  refs: Set<string>,
): Promise<Reading<T>> {
  if (!provider) return unknown(`no provider is configured for ${capability}`, now)
  let reading: Reading
  try {
    if (!provider.capabilities().includes(capability)) return unknown(`${provider.name} does not offer ${capability}`, now)
    if (provider.isWrite(capability)) return unknown(`${capability} on ${provider.name} is an action, not a read`, now)
    reading = await provider.read(capability, input)
  } catch (e) {
    return unknown(scrub(`${provider.name} could not read ${capability}: ${(e as Error).message}`, refs), now)
  }
  if (!isReading(reading)) return unknown(`${provider.name} gave an answer for ${capability} that is not a reading`, now)
  return (reading.reason === undefined ? reading : { ...reading, reason: scrub(reading.reason, refs) }) as Reading<T>
}

// Reads everything one site needs. The only calls made are the provider reads listed in CAPABILITIES.
export async function readSite(site: SiteConfig, tenants: TenantEntry[], now: Date): Promise<SiteReadings> {
  const refs = referencesOfSite(site)
  const read = <T>(p: LoadedProvider | undefined, cap: string, input?: unknown) => readCapability<T>(p, cap, input, now, refs)

  const entries = await Promise.all(
    site.environments.map(async (env, i): Promise<[string, EnvironmentReadings]> => {
      const next = site.environments[i + 1]
      const healthInput = (path?: string) => ({ url: env.health?.url, ...(path ?? env.health?.path ? { path: path ?? env.health?.path } : {}) })
      const [status, lastDeploy, ci, health, waiting, tenantReadings] = await Promise.all([
        read(env.host, CAPABILITIES.host.status, { branch: env.branch }),
        read(env.host, CAPABILITIES.host.lastDeploy, { branch: env.branch }),
        read(site.source, CAPABILITIES.source.ci, { branch: env.branch }),
        env.health ? read(env.host, CAPABILITIES.host.health, healthInput()) : Promise.resolve(unknown('no health address is configured', now)),
        next ? read(site.source, CAPABILITIES.source.compare, { base: next.branch, head: env.branch }) : Promise.resolve(undefined),
        Promise.all(
          tenants.map(async (t): Promise<[string, Reading]> => [
            t.slug,
            env.health ? await read(env.host, CAPABILITIES.host.health, healthInput(t.healthPath)) : unknown('no health address is configured', now),
          ]),
        ),
      ])
      const result: EnvironmentReadings = { status, lastDeploy, ci, health, tenantHealth: Object.fromEntries(tenantReadings) } as EnvironmentReadings
      if (waiting) result.waiting = waiting as Reading<WaitingInfo>
      return [env.name, result]
    }),
  )
  const plan = site.plan ? await read(site.plan, CAPABILITIES.plan.releasePlan) : undefined
  // Only when the site asks for it: the read starts Payload against the site's database.
  const migrations = site.payload && site.readMigrations === true ? await read(site.payload, CAPABILITIES.payload.migrateStatus) : undefined
  return {
    environments: Object.fromEntries(entries),
    ...(plan ? { plan: plan as Reading<ReleasePlanInfo> } : {}),
    ...(migrations ? { migrations: migrations as Reading<MigrationsInfo> } : {}),
  }
}
