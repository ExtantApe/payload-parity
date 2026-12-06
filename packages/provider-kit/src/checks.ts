import { createCallContext, defineProvider, isWriteCapability } from './define.js'
import { ProviderSettingsError } from './errors.js'
import { planProblems, readingProblems } from './reading.js'
import {
  PROVIDER_KINDS,
  type CallContext,
  type Capability,
  type Plan,
  type Provider,
  type ReadCapability,
  type SecretSources,
} from './types.js'

export type ContractMode = 'recorded' | 'failing'

export interface ContractOptions<S = unknown> {
  // Builds the provider. 'recorded' answers from recorded fixtures. 'failing' makes every call to the
  // outside service fail, the way an outage or a refused login would.
  makeProvider(mode: ContractMode): Provider<S>
  // Settings that must load.
  settings: unknown
  // Settings that must be refused with a clear message.
  invalidSettings: unknown[]
  // Made-up secret values behind the references in `settings`. Each should be at least 8 characters.
  secrets?: { env?: Record<string, string>; keychain?: Record<string, string> }
  // Input to pass to a capability, by name.
  inputs?: Record<string, unknown>
  // How many changes the recorded service has received since the last makeProvider('recorded') call.
  // Optional. When given, planning and dry runs must leave it at zero.
  writeCount?: () => number
}

export interface ContractCheck {
  name: string
  run(): Promise<void>
}

const fail = (message: string): never => {
  throw new Error(message)
}

function sourcesOf(options: { secrets?: ContractOptions['secrets'] }): SecretSources {
  const keychain = options.secrets?.keychain ?? {}
  return { env: { ...(options.secrets?.env ?? {}) }, keychain: async (name) => keychain[name] }
}

function secretValues(options: { secrets?: ContractOptions['secrets'] }): string[] {
  return [...Object.values(options.secrets?.env ?? {}), ...Object.values(options.secrets?.keychain ?? {})]
}

// Collects what is written to the console while `fn` runs.
async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = methods.map((m) => console[m])
  const lines: string[] = []
  for (const m of methods) console[m] = (...args: unknown[]) => void lines.push(args.map((a) => safeJson(a)).join(' '))
  try {
    return { result: await fn(), output: lines.join('\n') }
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i] as never))
  }
}

function safeJson(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`
  try {
    return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  } catch {
    return String(value)
  }
}

// Wraps every write's `apply` so the checks can tell whether it ran.
function withApplyCounter<S>(provider: Provider<S>): { provider: Provider<S>; applied: () => number } {
  let count = 0
  const can: Record<string, Capability<S>> = {}
  for (const [name, c] of Object.entries(provider.can)) {
    can[name] = isWriteCapability<S>(c)
      ? {
          plan: (ctx: CallContext<S>, input?: unknown) => c.plan(ctx, input),
          apply: (ctx: CallContext<S>, plan: Plan) => {
            count++
            return c.apply(ctx, plan)
          },
        }
      : c
  }
  return { provider: defineProvider({ name: provider.name, kind: provider.kind, settings: provider.settings, can }), applied: () => count }
}

// Calls every capability straight on the provider, with no safety net, and returns everything it gave back.
async function rawCalls<S>(provider: Provider<S>, options: ContractOptions<S>, mode: ContractMode): Promise<string[]> {
  const settings = provider.settings.parse(options.settings)
  const out: string[] = []
  for (const [name, c] of Object.entries(provider.can)) {
    const { ctx } = createCallContext(settings, sourcesOf(options))
    try {
      if (isWriteCapability<S>(c)) {
        const plan = await c.plan(ctx, options.inputs?.[name])
        out.push(safeJson(plan))
        if (mode === 'failing') out.push(safeJson(await c.apply(ctx, plan)))
      } else {
        out.push(safeJson(await (c as ReadCapability<S>)(ctx, options.inputs?.[name])))
      }
    } catch (e) {
      out.push(safeJson(e))
    }
  }
  return out
}

// The checks every provider must pass. Each throws with a plain message when it fails.
export function contractChecks<S>(options: ContractOptions<S>): ContractCheck[] {
  const sources = sourcesOf(options)
  const checks: ContractCheck[] = []
  const add = (name: string, run: () => Promise<void>): number => checks.push({ name, run })

  add('has a valid name and kind, and says what it can do', async () => {
    const p = options.makeProvider('recorded')
    if (!PROVIDER_KINDS.includes(p.kind)) fail(`kind "${String(p.kind)}" is not one of ${PROVIDER_KINDS.join(', ')}`)
    if (typeof p.name !== 'string' || p.name === '') fail('name is missing')
    if (Object.keys(p.can).length === 0) fail('can is empty')
  })

  add('loads the valid settings', async () => {
    options.makeProvider('recorded').load(options.settings, sources)
  })

  add('refuses invalid settings with a clear message', async () => {
    if (options.invalidSettings.length === 0) fail('the fixtures give no invalid settings to try')
    for (const bad of options.invalidSettings) {
      try {
        options.makeProvider('recorded').load(bad, sources)
      } catch (e) {
        if (!(e instanceof ProviderSettingsError)) fail(`invalid settings raised ${(e as Error)?.name ?? 'something'} instead of ProviderSettingsError`)
        if ((e as Error).message.trim().length < 20) fail('the refusal message is too short to help')
        for (const secret of secretValues(options)) {
          if ((e as Error).message.includes(secret)) fail('the refusal message repeats a secret value')
        }
        continue
      }
      fail('invalid settings were accepted')
    }
  })

  add('answers every capability with a reading or a plan', async () => {
    const loaded = options.makeProvider('recorded').load(options.settings, sources)
    for (const name of loaded.capabilities()) {
      if (loaded.isWrite(name)) {
        const plan = await loaded.plan(name, options.inputs?.[name])
        const problems = planProblems(plan)
        if (problems.length) fail(`${name}: plan is not valid (${problems.join('; ')})`)
      } else {
        const reading = await loaded.read(name, options.inputs?.[name])
        const problems = readingProblems(reading)
        if (problems.length) fail(`${name}: reading is not valid (${problems.join('; ')})`)
      }
    }
  })

  add('gives unknown with a reason when the service fails', async () => {
    const provider = options.makeProvider('failing')
    const settings = provider.settings.parse(options.settings)
    for (const [name, c] of Object.entries(provider.can)) {
      const { ctx } = createCallContext(settings, sources)
      if (isWriteCapability<S>(c)) {
        const plan = await c.plan(ctx, options.inputs?.[name]).catch(() => undefined)
        if (plan === undefined) continue
        const result = await c.apply(ctx, plan as Plan).catch(() => fail(`${name}: apply threw instead of returning a failed reading`))
        const problems = readingProblems(result)
        if (problems.length) fail(`${name}: apply gave an invalid reading when the service failed (${problems.join('; ')})`)
        if (result.state === 'ok') fail(`${name}: apply reported ok while the service was failing`)
      } else {
        const result = await (c as ReadCapability<S>)(ctx, options.inputs?.[name]).catch(() => fail(`${name}: read threw instead of returning unknown`))
        const problems = readingProblems(result)
        if (problems.length) fail(`${name}: read gave an invalid reading when the service failed (${problems.join('; ')})`)
        if (result.state !== 'unknown') fail(`${name}: a failed read must be unknown, not ${result.state}`)
      }
    }
  })

  add('returns a plan before a write does anything', async () => {
    const { provider, applied } = withApplyCounter(options.makeProvider('recorded'))
    const loaded = provider.load(options.settings, sources)
    for (const name of loaded.capabilities().filter((n) => loaded.isWrite(n))) {
      const plan = await loaded.plan(name, options.inputs?.[name])
      if (applied() !== 0 || (options.writeCount?.() ?? 0) !== 0) fail(`${name}: planning ran the action`)
      const dry = await loaded.apply(name, plan)
      if (!dry.dryRun || dry.result !== undefined) fail(`${name}: apply is not a dry run by default`)
      if (applied() !== 0 || (options.writeCount?.() ?? 0) !== 0) fail(`${name}: a dry run ran the action`)
    }
  })

  add('shows no secret value in any output', async () => {
    const secrets = secretValues(options)
    for (const s of secrets) if (s.length < 8) fail('the fixtures need secret values of at least 8 characters, so the check means something')
    const seen: string[] = []
    for (const mode of ['recorded', 'failing'] as const) {
      const provider = options.makeProvider(mode)
      const { result: raw, output } = await captureConsole(() => rawCalls(provider, options, mode))
      seen.push(...raw, output)
      const loaded = provider.load(options.settings, sources)
      seen.push(JSON.stringify(loaded.settings))
      for (const name of loaded.capabilities()) {
        if (loaded.isWrite(name)) {
          const plan = await loaded.plan(name, options.inputs?.[name]).catch((e: unknown) => safeJson(e))
          seen.push(safeJson(plan))
        } else {
          seen.push(safeJson(await loaded.read(name, options.inputs?.[name])))
        }
      }
    }
    for (const secret of secrets) {
      if (seen.some((text) => text.includes(secret))) fail('a secret value appeared in a reading, plan, error, setting or log line')
    }
  })

  return checks
}
