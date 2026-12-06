import {
  check,
  defineProvider,
  failed,
  isSecretRef,
  ok,
  redact,
  SecretError,
  unknown,
  type CallContext,
  type Plan,
  type Provider,
  type Reading,
  type SettingsSchema,
  type WriteCapability,
} from '@extantape/parity-provider-kit'

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun'

export interface PayloadCliSettings {
  /** The project folder, where Payload's config lives. */
  cwd: string
  packageManager: PackageManager
  /** Package script names the `script` action may run. Empty means none. */
  scripts: string[]
  /** Environment variables passed to each command, each a secret reference. */
  env: Record<string, string>
  /** How long one command may run, in milliseconds. */
  timeoutMs: number
}

export interface CommandRequest {
  command: string
  args: string[]
  cwd: string
  /** Resolved values for the settings' `env` references. */
  env: Record<string, string>
  timeoutMs: number
}

export interface CommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
}

/** Runs one command and says how it ended. Core supplies a real one. Tests supply a recorded one. */
export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>

export interface PayloadCliOptions {
  /** Required. The provider ships no runner of its own, so nothing runs unless the caller passes one. */
  run: CommandRunner
}

const MANAGERS: PackageManager[] = ['pnpm', 'npm', 'yarn', 'bun']
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MIGRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const RUN_FILE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*\.(ts|js|mjs|cjs|mts|cts)$/

const settingsSchema: SettingsSchema<PayloadCliSettings> = {
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (typeof o.cwd !== 'string' || o.cwd.trim() === '' || /[\0\n]/.test(o.cwd)) throw new Error('cwd is required: the project folder that holds the Payload config')
    const packageManager = o.packageManager ?? 'pnpm'
    if (!MANAGERS.includes(packageManager as PackageManager)) throw new Error(`packageManager must be one of ${MANAGERS.join(', ')}`)
    const scripts = o.scripts ?? []
    if (!Array.isArray(scripts) || scripts.some((s) => typeof s !== 'string' || !SCRIPT_NAME.test(s)))
      throw new Error('scripts must be a list of package script names such as "seed:test"')
    const env = o.env ?? {}
    if (typeof env !== 'object' || env === null || Array.isArray(env)) throw new Error('env must map variable names to secret references')
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME.test(k)) throw new Error('env has a variable name that is not valid')
      if (!isSecretRef(v)) throw new Error(`env.${k} must be a secret reference such as env:EXAMPLE_${k}`)
    }
    const timeoutMs = o.timeoutMs ?? 120_000
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 3_600_000)
      throw new Error('timeoutMs must be a whole number from 1000 to 3600000')
    return {
      cwd: o.cwd,
      packageManager: packageManager as PackageManager,
      scripts: scripts as string[],
      env: env as Record<string, string>,
      timeoutMs,
    }
  },
}

// How each package manager runs Payload's own CLI and a package script.
function payloadCommand(pm: PackageManager, args: string[]): { command: string; args: string[] } {
  switch (pm) {
    case 'pnpm':
      return { command: 'pnpm', args: ['exec', 'payload', ...args] }
    case 'npm':
      return { command: 'npx', args: ['--no-install', 'payload', ...args] }
    case 'yarn':
      return { command: 'yarn', args: ['payload', ...args] }
    case 'bun':
      return { command: 'bunx', args: ['payload', ...args] }
  }
}

const scriptCommand = (pm: PackageManager, name: string): { command: string; args: string[] } => ({ command: pm, args: ['run', name] })

// The commands this provider will build. Each is checked again at apply time, because a plan is data
// that can be edited between planning and applying.
type Action =
  | { kind: 'payload'; args: string[] }
  | { kind: 'script'; name: string }

const actionKey = (a: Action): string => (a.kind === 'payload' ? `payload ${a.args.join(' ')}` : `script ${a.name}`)

interface PlanWithAction extends Plan {
  action: string
  command: string
}

class Explained extends Error {}

async function resolveEnv(ctx: CallContext<PayloadCliSettings>): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const [name, ref] of Object.entries(ctx.settings.env)) out[name] = await ctx.secrets.resolve(ref)
  return out
}

interface Executed {
  result: CommandResult
  secrets: string[]
}

async function execute(run: CommandRunner, ctx: CallContext<PayloadCliSettings>, action: Action): Promise<Executed> {
  const env = await resolveEnv(ctx)
  const built = action.kind === 'payload' ? payloadCommand(ctx.settings.packageManager, action.args) : scriptCommand(ctx.settings.packageManager, action.name)
  try {
    const result = await run({ ...built, cwd: ctx.settings.cwd, env, timeoutMs: ctx.settings.timeoutMs })
    return { result, secrets: Object.values(env) }
  } catch (e) {
    const why = e instanceof Error && e.message ? redact(e.message, Object.values(env)) : 'no reason given'
    throw new Explained(`the command could not be started (${why})`)
  }
}

// Output is never copied into a reading except the parts parsed here. Real output can hold addresses
// and credentials, so a failure reports only how the command ended.
function endedBadly(r: CommandResult, what: string): string | undefined {
  if (r.timedOut) return `${what} ran out of time`
  if (r.exitCode === null) return `${what} was stopped before it finished`
  if (r.exitCode !== 0) return `${what} ended with exit code ${r.exitCode}`
  return undefined
}

export interface MigrationInfo {
  name: string
  ran: boolean
}

export interface MigrationStatus {
  migrations: MigrationInfo[]
  pending: string[]
}

const MIGRATION_LINE = /\b(\d{8}_\d{6}(?:_[A-Za-z0-9_-]+)?)\b/

/**
 * Reads the table `payload migrate:status` prints: one row per migration with a name that starts with
 * a date and time, and a Yes or No for whether it has run. Box drawing, bars and spacing are ignored.
 * Returns undefined when the text has no rows it can read.
 */
export function parseMigrateStatus(output: string): MigrationStatus | undefined {
  const migrations: MigrationInfo[] = []
  for (const line of output.split(/\r?\n/)) {
    const m = MIGRATION_LINE.exec(line)
    if (!m) continue
    const rest = line.replace(m[1] as string, ' ')
    const yes = /\b(yes|true)\b/i.test(rest)
    const no = /\b(no|false)\b/i.test(rest)
    if (yes === no) return undefined
    migrations.push({ name: m[1] as string, ran: yes })
  }
  if (migrations.length === 0) {
    return /\bno migrations\b/i.test(output) ? { migrations: [], pending: [] } : undefined
  }
  return { migrations, pending: migrations.filter((x) => !x.ran).map((x) => x.name) }
}

function writeAction(
  run: CommandRunner,
  action: string,
  describe: (ctx: CallContext<PayloadCliSettings>, input: Record<string, unknown> | undefined) => { act: Action; summary: string; reversible: boolean },
): WriteCapability<PayloadCliSettings, Record<string, unknown>> {
  return {
    async plan(ctx, input) {
      const { act, summary, reversible } = describe(ctx, input)
      const built = act.kind === 'payload' ? payloadCommand(ctx.settings.packageManager, act.args) : scriptCommand(ctx.settings.packageManager, act.name)
      const line = [built.command, ...built.args].join(' ')
      const plan: PlanWithAction = {
        kind: 'plan',
        action,
        summary,
        steps: [`Run \`${line}\` in ${ctx.settings.cwd}`, `Stop after ${Math.round(ctx.settings.timeoutMs / 1000)} seconds if it has not finished`],
        reversible,
        command: actionKey(act),
      }
      return plan
    },

    async apply(ctx, plan): Promise<Reading> {
      try {
        // Rebuild the action from the plan's own words and refuse anything this provider would not have planned.
        const act = parseKey((plan as Partial<PlanWithAction>).command, plan.action, action, ctx.settings)
        const { result } = await execute(run, ctx, act)
        const bad = endedBadly(result, action)
        if (bad) return failed(bad, ctx.now())
        return ok({ action, exitCode: 0 }, ctx.now())
      } catch (e) {
        if (e instanceof Explained || e instanceof SecretError) return unknown(e.message, ctx.now())
        return unknown(`${action} could not be run`, ctx.now())
      }
    },
  }
}

// Turns a plan's command text back into an action, but only one that the named capability may plan.
function parseKey(text: unknown, planAction: string, capability: string, settings: PayloadCliSettings): Action {
  if (planAction !== capability || typeof text !== 'string') throw new Explained('the plan does not belong to this action')
  const fixed: Record<string, string> = {
    migrate: 'payload migrate',
    generateTypes: 'payload generate:types',
    generateImportmap: 'payload generate:importmap',
  }
  const fixedText = fixed[capability]
  if (fixedText !== undefined) {
    if (text !== fixedText) throw new Explained('the plan does not match the action')
    return { kind: 'payload', args: text.split(' ').slice(1) }
  }
  const [head, ...rest] = text.split(' ')
  if (capability === 'migrateCreate' && head === 'payload' && rest[0] === 'migrate:create' && rest.length === 2 && MIGRATION_NAME.test(rest[1] as string))
    return { kind: 'payload', args: rest }
  if (capability === 'run' && head === 'payload' && rest[0] === 'run' && rest.length === 2 && isRunFile(rest[1] as string)) return { kind: 'payload', args: rest }
  if (capability === 'script' && head === 'script' && rest.length === 1 && settings.scripts.includes(rest[0] as string)) return { kind: 'script', name: rest[0] as string }
  throw new Explained('the plan does not match the action')
}

const isRunFile = (file: string): boolean => RUN_FILE.test(file) && !file.split('/').includes('..')

function need(input: Record<string, unknown> | undefined, key: string, what: string): string {
  const v = input?.[key]
  if (typeof v !== 'string' || v === '') throw new Error(`${what} is required`)
  return v
}

export function createPayloadCliProvider(options: PayloadCliOptions): Provider<PayloadCliSettings> {
  const { run } = options
  if (typeof run !== 'function') throw new Error('createPayloadCliProvider needs a run function; nothing runs by default')

  return defineProvider<PayloadCliSettings>({
    name: 'payload-cli',
    kind: 'payload',
    settings: settingsSchema,
    can: {
      // Read-only: which migrations have run and which are waiting.
      async migrateStatus(ctx): Promise<Reading> {
        try {
          const { result } = await execute(run, ctx, { kind: 'payload', args: ['migrate:status'] })
          const bad = endedBadly(result, 'migrate:status')
          if (bad) return unknown(bad, ctx.now())
          const status = parseMigrateStatus(result.stdout)
          if (!status) return unknown('the migrate:status output could not be read as a migration table', ctx.now())
          if (status.pending.length > 0) {
            const n = status.pending.length
            return check(`${n} migration${n === 1 ? ' is' : 's are'} waiting to run`, status, ctx.now())
          }
          return ok(status, ctx.now())
        } catch (e) {
          if (e instanceof Explained || e instanceof SecretError) return unknown(e.message, ctx.now())
          return unknown('migrate:status could not be run', ctx.now())
        }
      },

      migrate: writeAction(run, 'migrate', () => ({
        act: { kind: 'payload', args: ['migrate'] },
        summary: 'Run the migrations that have not run yet, using Payload\'s own CLI.',
        reversible: false,
      })),

      migrateCreate: writeAction(run, 'migrateCreate', (_ctx, input) => {
        const name = need(input, 'name', 'the migration name')
        if (!MIGRATION_NAME.test(name)) throw new Error('the migration name may use letters, numbers, underscores and hyphens only')
        return { act: { kind: 'payload', args: ['migrate:create', name] }, summary: `Create a migration file named ${name}.`, reversible: true }
      }),

      generateTypes: writeAction(run, 'generateTypes', () => ({
        act: { kind: 'payload', args: ['generate:types'] },
        summary: 'Write Payload\'s generated types file.',
        reversible: true,
      })),

      generateImportmap: writeAction(run, 'generateImportmap', () => ({
        act: { kind: 'payload', args: ['generate:importmap'] },
        summary: 'Write Payload\'s generated import map.',
        reversible: true,
      })),

      run: writeAction(run, 'run', (_ctx, input) => {
        const file = need(input, 'file', 'the script file')
        if (!isRunFile(file)) throw new Error('the script file must be a .ts, .js or similar file inside the project')
        return { act: { kind: 'payload', args: ['run', file] }, summary: `Run ${file} with Payload's own CLI.`, reversible: false }
      }),

      script: writeAction(run, 'script', (ctx, input) => {
        const name = need(input, 'name', 'the script name')
        if (!ctx.settings.scripts.includes(name)) throw new Error(`"${name}" is not in the allowed scripts list in the settings`)
        return { act: { kind: 'script', name }, summary: `Run the project's "${name}" package script.`, reversible: false }
      }),
    },
  })
}
