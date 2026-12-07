// The kinds of service a provider can stand for.
export const PROVIDER_KINDS = ['host', 'database', 'source', 'payload', 'assistant', 'plan', 'notifier'] as const
export type ProviderKind = (typeof PROVIDER_KINDS)[number]

export const READING_STATES = ['ok', 'check', 'failed', 'unknown'] as const
export type ReadingState = (typeof READING_STATES)[number]

/**
 * What a read gives back. A read that failed or could not be made is `unknown` with a reason,
 * never zero, an empty list or an empty string. An unknown or failed reading carries no value.
 */
export interface Reading<T = unknown> {
  state: ReadingState
  /** Required for every state except `ok`. One plain line a person can read. */
  reason?: string
  value?: T
  /** ISO 8601 time the read was made. */
  readAt: string
}

/** A settings schema. Zod schemas fit, and so does any object with a `parse` that throws on bad input. */
export interface SettingsSchema<S> {
  parse(input: unknown): S
}

/** What a write would do, shown before anything runs. */
export interface Plan {
  kind: 'plan'
  /** The capability name, for example `deploy`. */
  action: string
  /** One sentence for a person. */
  summary: string
  /** Each thing the action would do, in order. Never empty. */
  steps: string[]
  /** True when the action can be undone. */
  reversible: boolean
}

/**
 * A secret reference: `env:NAME` or `keychain:NAME`. Settings hold references only.
 * The value is fetched at the moment it is needed and is never stored or logged.
 */
export type SecretRef = `env:${string}` | `keychain:${string}`

export interface SecretAccess {
  resolve(ref: string): Promise<string>
}

export interface CallContext<S> {
  settings: S
  secrets: SecretAccess
  now(): Date
}

export type ReadCapability<S, I = unknown> = (ctx: CallContext<S>, input?: I) => Promise<Reading>

/** A write. `plan` says what would happen and changes nothing. `apply` does it. */
export interface WriteCapability<S, I = unknown> {
  plan(ctx: CallContext<S>, input?: I): Promise<Plan>
  apply(ctx: CallContext<S>, plan: Plan): Promise<Reading>
}

export type Capability<S> = ReadCapability<S, any> | WriteCapability<S, any> // eslint-disable-line @typescript-eslint/no-explicit-any

export interface ProviderDefinition<S> {
  name: string
  kind: ProviderKind
  settings: SettingsSchema<S>
  /** Only what this provider supports. */
  can: Record<string, Capability<S>>
}

export interface SecretSources {
  env?: Record<string, string | undefined>
  keychain?: (name: string) => Promise<string | undefined>
}

export interface Provider<S = unknown> extends ProviderDefinition<S> {
  load(rawSettings: unknown, sources?: SecretSources): LoadedProvider<S>
}

export interface ApplyResult {
  dryRun: boolean
  plan: Plan
  /** Present when the action really ran, or when the plan was refused. A good dry run has none. */
  result?: Reading
}

export interface LoadedProvider<S = unknown> {
  readonly name: string
  readonly kind: ProviderKind
  readonly settings: S
  capabilities(): string[]
  isWrite(capability: string): boolean
  /** Never throws. A failure comes back as an `unknown` reading with a reason. */
  read(capability: string, input?: unknown): Promise<Reading>
  /** Says what the action would do. Changes nothing. */
  plan(capability: string, input?: unknown): Promise<Plan>
  /** A dry run unless `dryRun: false` is passed. A dry run never calls the provider. */
  apply(capability: string, plan: Plan, options?: { dryRun?: boolean }): Promise<ApplyResult>
}
