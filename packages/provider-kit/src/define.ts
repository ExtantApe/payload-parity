import { ProviderCallError, ProviderDefinitionError, ProviderSettingsError } from './errors.js'
import { failed, isPlan, isReading, unknown } from './reading.js'
import { createSecretAccess, redact, type TrackedSecrets } from './secrets.js'
import {
  PROVIDER_KINDS,
  type ApplyResult,
  type CallContext,
  type Capability,
  type LoadedProvider,
  type Plan,
  type Provider,
  type ProviderDefinition,
  type Reading,
  type ReadCapability,
  type SecretSources,
  type WriteCapability,
} from './types.js'

const NAME = /^[a-z][a-z0-9-]*$/
const CAPABILITY = /^[a-z][A-Za-z0-9]*$/

export const isWriteCapability = <S>(c: unknown): c is WriteCapability<S> =>
  typeof c === 'object' &&
  c !== null &&
  typeof (c as WriteCapability<S>).plan === 'function' &&
  typeof (c as WriteCapability<S>).apply === 'function'

const isReadCapability = <S>(c: unknown): c is ReadCapability<S> => typeof c === 'function'

// Checks the definition and returns a provider. Throws a clear message when the definition is wrong.
export function defineProvider<S>(definition: ProviderDefinition<S>): Provider<S> {
  if (!NAME.test(definition.name ?? '')) throw new ProviderDefinitionError('name must be lowercase words joined with hyphens')
  if (!PROVIDER_KINDS.includes(definition.kind)) throw new ProviderDefinitionError(`kind must be one of ${PROVIDER_KINDS.join(', ')}`)
  if (typeof definition.settings?.parse !== 'function') throw new ProviderDefinitionError('settings needs a schema with a parse function')
  const names = Object.keys(definition.can ?? {})
  if (names.length === 0) throw new ProviderDefinitionError('can must list at least one thing the provider supports')
  for (const n of names) {
    if (!CAPABILITY.test(n)) throw new ProviderDefinitionError(`capability name "${n}" must be camelCase`)
    const c = definition.can[n]
    if (!isReadCapability(c) && !isWriteCapability(c)) {
      throw new ProviderDefinitionError(`capability "${n}" must be a read function or a { plan, apply } pair`)
    }
  }
  const provider: Provider<S> = {
    ...definition,
    load: (rawSettings, sources) => load(provider, rawSettings, sources),
  }
  return provider
}

// Builds the context a capability receives. Exported so the contract tests can call a capability directly.
export function createCallContext<S>(settings: S, sources?: SecretSources): { ctx: CallContext<S>; secrets: TrackedSecrets } {
  const secrets = createSecretAccess(sources)
  return { ctx: { settings, secrets, now: () => new Date() }, secrets }
}

function describeError(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'the provider failed without saying why'
}

function load<S>(provider: Provider<S>, rawSettings: unknown, sources?: SecretSources): LoadedProvider<S> {
  let settings: S
  try {
    settings = provider.settings.parse(rawSettings)
  } catch (e) {
    throw new ProviderSettingsError(provider.name, describeError(e))
  }
  const get = (name: string): Capability<S> => {
    const c = Object.hasOwn(provider.can, name) ? provider.can[name] : undefined
    if (c === undefined) throw new ProviderCallError(provider.name, name, 'this provider does not support it')
    return c
  }

  return {
    name: provider.name,
    kind: provider.kind,
    settings,
    capabilities: () => Object.keys(provider.can),
    isWrite: (capability) => isWriteCapability<S>(get(capability)),

    async read(capability, input): Promise<Reading> {
      const { ctx, secrets } = createCallContext(settings, sources)
      try {
        const c = get(capability)
        if (!isReadCapability<S>(c)) return unknown(`"${capability}" is a write; ask for its plan first`)
        const result: unknown = await c(ctx, input)
        if (!isReading(result)) return unknown(`${provider.name} gave an answer for "${capability}" that is not a valid reading`)
        return result
      } catch (e) {
        return unknown(redact(describeError(e), secrets.seen))
      }
    },

    async plan(capability, input): Promise<Plan> {
      const { ctx, secrets } = createCallContext(settings, sources)
      let plan: unknown
      try {
        const c = get(capability)
        if (!isWriteCapability<S>(c)) throw new Error('it only reads, so there is nothing to plan')
        plan = await c.plan(ctx, input)
      } catch (e) {
        throw new ProviderCallError(provider.name, capability, redact(describeError(e), secrets.seen))
      }
      if (!isPlan(plan)) throw new ProviderCallError(provider.name, capability, 'the plan it gave is not valid')
      return plan
    },

    async apply(capability, plan, options): Promise<ApplyResult> {
      if (options?.dryRun !== false) return { dryRun: true, plan }
      const { ctx, secrets } = createCallContext(settings, sources)
      try {
        const c = get(capability)
        if (!isWriteCapability<S>(c)) return { dryRun: false, plan, result: failed(`"${capability}" is not a write`) }
        const result: unknown = await c.apply(ctx, plan)
        return {
          dryRun: false,
          plan,
          result: isReading(result) ? result : unknown('the provider gave an answer that is not a valid reading'),
        }
      } catch (e) {
        return { dryRun: false, plan, result: failed(redact(describeError(e), secrets.seen)) }
      }
    },
  }
}
