import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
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
  /** The project folder, where Payload's config lives. Always absolute once loaded. */
  cwd: string
  packageManager: PackageManager
  /** Package script names the `script` action may run. Empty means none. */
  scripts: string[]
  /** Files the `run` action may run, as paths inside the project. Empty means none. */
  runFiles: string[]
  /** Environment variables passed to each command, each a secret reference. */
  env: Record<string, string>
  /** How long one command may run, in milliseconds. */
  timeoutMs: number
}

export interface CommandRequest {
  command: string
  args: string[]
  cwd: string
  /**
   * The whole environment for the command: a few host variables (see `HOST_ENV`) and the resolved
   * values for the settings' `env` references.
   */
  env: Record<string, string>
  timeoutMs: number
}

export interface CommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
}

/**
 * Runs one command and says how it ended. This package ships none; tests supply a recorded one.
 * A real runner must:
 * - start `command` with `args` as a list, with no shell (`spawn` with `shell: false`);
 * - use `env` as the child's whole environment, and never merge `process.env` into it;
 * - after `timeoutMs`, stop the command and every process it started (its own process group on
 *   macOS and Linux, the process tree on Windows), then answer with `timedOut: true`.
 */
export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>

export interface PayloadCliOptions {
  /** Required. The provider ships no runner of its own, so nothing runs unless the caller passes one. */
  run: CommandRunner
  /**
   * The folder a relative `cwd` starts from: the folder that holds the config file
   * (`import.meta.dirname` there). Without it, `cwd` must be absolute.
   */
  baseDir?: string
}

/** The only variables taken from the host, so the package manager can be found and write temp files. */
export const HOST_ENV = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP']

// Payload connects the database to answer migrate:status. In production an adapter can run migrations
// as it connects, and PAYLOAD_DROP_DATABASE empties the database, so the status run turns both off.
const STATUS_ENV = { NODE_ENV: 'development', PAYLOAD_DROP_DATABASE: 'false' }

const MANAGERS: PackageManager[] = ['pnpm', 'npm', 'yarn', 'bun']
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MIGRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const RUN_FILE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*\.(ts|js|mjs|cjs|mts|cts)$/

const isRunFile = (file: string): boolean =>
  RUN_FILE.test(file) && !file.split('/').some((part) => part === '..' || part.toLowerCase() === 'node_modules')

const settingsSchema = (baseDir: string | undefined): SettingsSchema<PayloadCliSettings> => ({
  parse(input) {
    const o = (input ?? {}) as Record<string, unknown>
    if (typeof o.cwd !== 'string' || o.cwd.trim() === '' || /[\0\n]/.test(o.cwd)) throw new Error('cwd is required: the project folder that holds the Payload config')
    if (!isAbsolute(o.cwd) && !baseDir) throw new Error('cwd must be absolute, or the provider must be given baseDir (the folder of the config file)')
    const cwd = isAbsolute(o.cwd) ? o.cwd : resolve(baseDir as string, o.cwd)
    const packageManager = o.packageManager ?? 'pnpm'
    if (!MANAGERS.includes(packageManager as PackageManager)) throw new Error(`packageManager must be one of ${MANAGERS.join(', ')}`)
    const scripts = o.scripts ?? []
    if (!Array.isArray(scripts) || scripts.some((s) => typeof s !== 'string' || !SCRIPT_NAME.test(s)))
      throw new Error('scripts must be a list of package script names such as "seed:test"')
    const runFiles = o.runFiles ?? []
    if (!Array.isArray(runFiles) || runFiles.some((f) => typeof f !== 'string' || !isRunFile(f)))
      throw new Error('runFiles must be a list of .ts, .js or similar files inside the project, outside node_modules')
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
      cwd,
      packageManager: packageManager as PackageManager,
      scripts: scripts as string[],
      runFiles: runFiles as string[],
      env: env as Record<string, string>,
      timeoutMs,
    }
  },
})

// How each package manager runs Payload's own CLI and a package script. Each form runs what is
// installed: none may fetch the package, or run a package script that happens to be named "payload".
function payloadCommand(pm: PackageManager, args: string[]): { command: string; args: string[] } {
  switch (pm) {
    case 'pnpm':
      return { command: 'pnpm', args: ['exec', 'payload', ...args] }
    case 'npm':
      return { command: 'npx', args: ['--no-install', 'payload', ...args] }
    case 'yarn':
      return { command: 'yarn', args: ['exec', 'payload', ...args] }
    case 'bun':
      return { command: 'bunx', args: ['--no-install', 'payload', ...args] }
  }
}

const scriptCommand = (pm: PackageManager, name: string): { command: string; args: string[] } => ({ command: pm, args: ['run', name] })

// The commands this provider will build. Each is checked again at apply time, because a plan is data
// that can be edited between planning and applying.
type Action =
  | { kind: 'payload'; args: string[] }
  | { kind: 'script'; name: string }

const actionKey = (a: Action): string => (a.kind === 'payload' ? `payload ${a.args.join(' ')}` : `script ${a.name}`)

const commandFor = (pm: PackageManager, act: Action): { command: string; args: string[] } =>
  act.kind === 'payload' ? payloadCommand(pm, act.args) : scriptCommand(pm, act.name)

interface PlanWithAction extends Plan {
  action: string
  command: string
}

// The words a person approves. They are built from the action alone, at plan time and again at apply
// time, so what runs is always what was shown.
function describePlan(settings: PayloadCliSettings, action: string, act: Action): PlanWithAction {
  const target = act.kind === 'script' ? act.name : (act.args[1] ?? '')
  const words: Record<string, [summary: string, reversible: boolean]> = {
    migrate: ["Run the migrations that have not run yet, using Payload's own CLI.", false],
    migrateCreate: [`Create a migration file named ${target}.`, true],
    generateTypes: ["Write Payload's generated types file.", true],
    generateImportmap: ["Write Payload's generated import map.", true],
    run: [`Run ${target} with Payload's own CLI.`, false],
    script: [`Run the project's "${target}" package script.`, false],
  }
  const [summary, reversible] = words[action] as [string, boolean]
  const built = commandFor(settings.packageManager, act)
  return {
    kind: 'plan',
    action,
    summary,
    steps: [`Run \`${[built.command, ...built.args].join(' ')}\` in ${settings.cwd}`, `Stop after ${Math.round(settings.timeoutMs / 1000)} seconds if it has not finished`],
    reversible,
    command: actionKey(act),
  }
}

class Explained extends Error {}

// The file must really be inside the project once every link is followed, and outside node_modules.
async function checkRunFile(cwd: string, file: string): Promise<void> {
  let inside: string
  try {
    const root = await realpath(cwd)
    const real = await realpath(resolve(root, file))
    inside = relative(root, real)
    if (!(await stat(real)).isFile()) throw new Error('not a file')
  } catch {
    throw new Explained('the script file was not found in the project, so nothing ran')
  }
  const parts = inside.split(sep)
  if (isAbsolute(inside) || parts[0] === '..') throw new Explained('the script file is outside the project, so nothing ran')
  if (parts.some((part) => part.toLowerCase() === 'node_modules')) throw new Explained('the script file is inside node_modules, so nothing ran')
  if (!isRunFile(parts.join('/'))) throw new Explained('the script file leads to a file that cannot be run, so nothing ran')
}

async function resolveEnv(ctx: CallContext<PayloadCliSettings>): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const [name, ref] of Object.entries(ctx.settings.env)) out[name] = await ctx.secrets.resolve(ref)
  return out
}

async function execute(
  run: CommandRunner,
  ctx: CallContext<PayloadCliSettings>,
  action: Action,
  fixed: Record<string, string> = {},
): Promise<CommandResult> {
  const resolved = await resolveEnv(ctx)
  const host: Record<string, string> = {}
  for (const name of HOST_ENV) {
    const value = process.env[name]
    if (value !== undefined) host[name] = value
  }
  const built = commandFor(ctx.settings.packageManager, action)
  try {
    return await run({ ...built, cwd: ctx.settings.cwd, env: { ...host, ...resolved, ...fixed }, timeoutMs: ctx.settings.timeoutMs })
  } catch (e) {
    const why = e instanceof Error && e.message ? redact(e.message, Object.values(resolved)) : 'no reason given'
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
  choose: (ctx: CallContext<PayloadCliSettings>, input: Record<string, unknown> | undefined) => Action,
): WriteCapability<PayloadCliSettings, Record<string, unknown>> {
  return {
    async plan(ctx, input) {
      return describePlan(ctx.settings, action, choose(ctx, input))
    },

    async apply(ctx, plan): Promise<Reading> {
      try {
        // Rebuild the action from the plan's own words and refuse anything this provider would not have planned.
        const act = parseKey((plan as Partial<PlanWithAction>).command, plan.action, action, ctx.settings)
        const expected = describePlan(ctx.settings, action, act)
        if (plan.summary !== expected.summary || plan.reversible !== expected.reversible || JSON.stringify(plan.steps) !== JSON.stringify(expected.steps))
          throw new Explained('the plan does not say what would run, so nothing ran; make a new plan')
        if (action === 'run' && act.kind === 'payload') await checkRunFile(ctx.settings.cwd, act.args[1] as string)
        const result = await execute(run, ctx, act)
        const bad = endedBadly(result, action)
        // A command that was cut off may have done part of its work, so that is not a plain failure.
        if (bad && (result.timedOut || result.exitCode === null)) return unknown(`${bad}, so it may have partly run`, ctx.now())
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
  if (capability === 'run' && head === 'payload' && rest[0] === 'run' && rest.length === 2 && settings.runFiles.includes(rest[1] as string))
    return { kind: 'payload', args: rest }
  if (capability === 'script' && head === 'script' && rest.length === 1 && settings.scripts.includes(rest[0] as string)) return { kind: 'script', name: rest[0] as string }
  throw new Explained('the plan does not match the action')
}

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
    settings: settingsSchema(options.baseDir),
    can: {
      // Which migrations have run and which are waiting. It runs no migration, but Payload connects the
      // database to answer, and an adapter may create indexes or collections as it connects.
      async migrateStatus(ctx): Promise<Reading> {
        try {
          const result = await execute(run, ctx, { kind: 'payload', args: ['migrate:status'] }, STATUS_ENV)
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

      migrate: writeAction(run, 'migrate', () => ({ kind: 'payload', args: ['migrate'] })),

      migrateCreate: writeAction(run, 'migrateCreate', (_ctx, input) => {
        const name = need(input, 'name', 'the migration name')
        if (!MIGRATION_NAME.test(name)) throw new Error('the migration name may use letters, numbers, underscores and hyphens only')
        return { kind: 'payload', args: ['migrate:create', name] }
      }),

      generateTypes: writeAction(run, 'generateTypes', () => ({ kind: 'payload', args: ['generate:types'] })),

      generateImportmap: writeAction(run, 'generateImportmap', () => ({ kind: 'payload', args: ['generate:importmap'] })),

      run: writeAction(run, 'run', (ctx, input) => {
        const file = need(input, 'file', 'the script file')
        if (!ctx.settings.runFiles.includes(file)) throw new Error('the script file is not in the runFiles list in the settings')
        return { kind: 'payload', args: ['run', file] }
      }),

      script: writeAction(run, 'script', (ctx, input) => {
        const name = need(input, 'name', 'the script name')
        if (!ctx.settings.scripts.includes(name)) throw new Error(`"${name}" is not in the allowed scripts list in the settings`)
        return { kind: 'script', name }
      }),
    },
  })
}
