import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { HOST_ENV, createPayloadCliProvider, parseMigrateStatus, type CommandRunner } from '../src/index.js'
import { DATABASE_URL, PAYLOAD_SECRET, failingRunner, recordedRunner, standardAnswers, text, type Recorded } from './recorded.js'

const settings = {
  cwd: '/work/example-site',
  packageManager: 'pnpm',
  scripts: ['seed:test'],
  runFiles: ['scripts/seed.ts'],
  env: { DATABASE_URI: 'env:EXAMPLE_DATABASE_URI', PAYLOAD_SECRET: 'env:EXAMPLE_PAYLOAD_SECRET' },
}
const env = { EXAMPLE_DATABASE_URI: DATABASE_URL, EXAMPLE_PAYLOAD_SECRET: PAYLOAD_SECRET }
const sources = { env }
const inputs = {
  migrateCreate: { name: 'add_toads' },
  run: { file: 'scripts/seed.ts' },
  script: { name: 'seed:test' },
}

let recorded: Recorded = recordedRunner(standardAnswers())
runProviderContract({
  makeProvider: (mode) => {
    if (mode === 'recorded') recorded = recordedRunner(standardAnswers())
    return createPayloadCliProvider({ run: mode === 'recorded' ? recorded.run : failingRunner })
  },
  settings,
  invalidSettings: [
    {},
    { ...settings, cwd: '' },
    { ...settings, packageManager: 'make' },
    { ...settings, scripts: ['seed test; rm'] },
    { ...settings, env: { DATABASE_URI: DATABASE_URL } },
    { ...settings, env: { 'BAD NAME': 'env:EXAMPLE_DATABASE_URI' } },
    { ...settings, timeoutMs: 5 },
  ],
  secrets: { env },
  inputs,
  writeCount: () => recorded.writes(),
})

const load = (run: CommandRunner, raw: unknown = settings, from: { env: Record<string, string> } = sources) => createPayloadCliProvider({ run }).load(raw, from)

// A made-up project on disk, for the checks that look at real files. Only this folder is removed.
let temp = ''
let project = ''
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), 'parity-payload-cli-'))
  project = join(temp, 'project')
  const put = async (path: string) => {
    await mkdir(dirname(join(temp, path)), { recursive: true })
    await writeFile(join(temp, path), '')
  }
  await put('project/scripts/seed.ts')
  await put('project/scripts/other.ts')
  await put('project/node_modules/pkg/tool.js')
  await put('project/notes.txt')
  await put('outside/steal.ts')
  await symlink(join(temp, 'outside', 'steal.ts'), join(project, 'scripts', 'out.ts'))
  await symlink(join(temp, 'outside'), join(project, 'linked'))
  await symlink(join(project, 'node_modules', 'pkg', 'tool.js'), join(project, 'scripts', 'dep.js'))
  await symlink(join(project, 'notes.txt'), join(project, 'scripts', 'notes.ts'))
  await symlink(join(project, 'scripts', 'other.ts'), join(project, 'scripts', 'alias.ts'))
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'made-up-project', scripts: { 'seed:test': 'node scripts/seed.js', odd: 7 } }))
  // A program and a file that `yarn run` or `bun run` would fall back to when no package script has the name.
  await put('project/node_modules/.bin/tool')
  await put('project/build.ts')
  await mkdir(join(temp, 'bare'), { recursive: true })
  await writeFile(join(temp, 'broken.json'), '{ not json')
  await mkdir(join(temp, 'broken'), { recursive: true })
  await writeFile(join(temp, 'broken', 'package.json'), '{ not json')
})
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true })
})

describe('payload-cli provider', () => {
  it('is a payload provider; only migrateStatus reads', () => {
    const p = load(recordedRunner().run)
    expect(p.kind).toBe('payload')
    expect(p.capabilities().sort()).toEqual(['generateImportmap', 'generateTypes', 'migrate', 'migrateCreate', 'migrateStatus', 'run', 'script'])
    expect(p.capabilities().filter((c) => !p.isWrite(c))).toEqual(['migrateStatus'])
  })

  it('refuses to be built without a runner, and runs nothing on load, plan or dry run', async () => {
    expect(() => createPayloadCliProvider({} as never)).toThrow(/nothing runs by default/)
    const rec = recordedRunner(standardAnswers())
    const p = load(rec.run)
    for (const name of p.capabilities().filter((c) => p.isWrite(c))) {
      const plan = await p.plan(name, inputs[name as keyof typeof inputs])
      await p.apply(name, plan)
    }
    expect(rec.calls).toEqual([])
  })

  describe('migrateStatus', () => {
    it('reads pending migrations as check, with the names', async () => {
      const r = await load(recordedRunner(standardAnswers()).run).read('migrateStatus')
      expect(r.state).toBe('check')
      expect(r.reason).toBe('1 migration is waiting to run')
      expect(r.value).toEqual({
        migrations: [
          { name: '20260105_101500_add_ponds', ran: true },
          { name: '20260112_160000_add_frogs', ran: true },
          { name: '20260120_083000_add_tags', ran: false },
        ],
        pending: ['20260120_083000_add_tags'],
      })
    })

    it('is ok when everything has run, and when there are no migrations at all', async () => {
      const clean = await load(recordedRunner(standardAnswers('migrate-status-clean')).run).read('migrateStatus')
      expect(clean.state).toBe('ok')
      expect((clean.value as { pending: string[] }).pending).toEqual([])
      const empty = await load(recordedRunner(standardAnswers('migrate-status-empty')).run).read('migrateStatus')
      expect(empty).toMatchObject({ state: 'ok', value: { migrations: [], pending: [] } })
    })

    it('runs the status command only, in the project folder, with the resolved environment', async () => {
      const rec = recordedRunner(standardAnswers())
      await load(rec.run).read('migrateStatus')
      expect(rec.calls).toHaveLength(1)
      expect(rec.calls[0]).toMatchObject({
        command: 'pnpm',
        args: ['exec', 'payload', 'migrate:status'],
        cwd: '/work/example-site',
        env: { DATABASE_URI: DATABASE_URL, PAYLOAD_SECRET },
        timeoutMs: 120000,
      })
    })

    it('is unknown for output it cannot read, never zero migrations', async () => {
      for (const name of ['migrate-status-garbage', 'migrate-status-ambiguous']) {
        const r = await load(recordedRunner(standardAnswers(name)).run).read('migrateStatus')
        expect(r).toMatchObject({ state: 'unknown', reason: 'the migrate:status output could not be read as a migration table' })
      }
    })

    it('is unknown when the command fails, times out or is stopped, with only the way it ended', async () => {
      const answer = (a: object) => load(recordedRunner({ 'pnpm exec payload migrate:status': a }).run).read('migrateStatus')
      const refused = await answer({ exitCode: 2, stderr: `cannot connect to ${DATABASE_URL}` })
      expect(refused.reason).toBe('migrate:status ended with exit code 2')
      expect(JSON.stringify(refused)).not.toContain('madeUpPassword')
      expect((await answer({ exitCode: null, timedOut: true })).reason).toBe('migrate:status ran out of time')
      expect((await answer({ exitCode: null })).reason).toBe('migrate:status was stopped before it finished')
    })

    it('is unknown when the runner throws, with the secrets scrubbed', async () => {
      const r = await load(failingRunner).read('migrateStatus')
      expect(r.state).toBe('unknown')
      expect(JSON.stringify(r)).not.toContain('madeUpPassword')
      expect(JSON.stringify(r)).not.toContain(DATABASE_URL)
    })

    it('is unknown when a secret is missing, and runs nothing', async () => {
      const rec = recordedRunner(standardAnswers())
      const r = await createPayloadCliProvider({ run: rec.run }).load(settings, { env: {} }).read('migrateStatus')
      expect(r.state).toBe('unknown')
      expect(r.reason).toContain('env:EXAMPLE_DATABASE_URI')
      expect(rec.calls).toEqual([])
    })

    it('uses each package manager its own way', async () => {
      const lines = { pnpm: 'pnpm exec payload', npm: 'npx --no-install payload', yarn: 'yarn exec payload', bun: 'bunx --no-install payload' }
      for (const [pm, prefix] of Object.entries(lines)) {
        const rec = recordedRunner({ [`${prefix} migrate:status`]: { stdout: text('migrate-status-clean') } })
        const r = await load(rec.run, { ...settings, packageManager: pm }).read('migrateStatus')
        expect(r.state, pm).toBe('ok')
      }
    })
  })

  describe('writes', () => {
    const cases: [string, string, unknown][] = [
      ['migrate', 'pnpm exec payload migrate', undefined],
      ['migrateCreate', 'pnpm exec payload migrate:create add_toads', inputs.migrateCreate],
      ['generateTypes', 'pnpm exec payload generate:types', undefined],
      ['generateImportmap', 'pnpm exec payload generate:importmap', undefined],
      ['run', 'pnpm exec payload run scripts/seed.ts', inputs.run],
      ['script', 'pnpm run seed:test', inputs.script],
    ]
    for (const [name, line, input] of cases) {
      it(`${name}: plans the command, does nothing by default, runs it only when dryRun is false`, async () => {
        const rec = recordedRunner(standardAnswers())
        const p = load(rec.run, { ...settings, cwd: project })
        const plan = await p.plan(name, input)
        expect(plan.steps[0]).toBe(`Run \`${line}\` in ${project}`)
        expect((await p.apply(name, plan)).dryRun).toBe(true)
        expect(rec.calls).toEqual([])
        const out = await p.apply(name, plan, { dryRun: false })
        expect(out.result?.state).toBe('ok')
        expect(rec.calls.map((c) => [c.command, ...c.args].join(' '))).toEqual([line])
      })
    }

    it('reports a non-zero exit as failed with only the exit code', async () => {
      const rec = recordedRunner({ 'pnpm exec payload migrate': { exitCode: 1, stderr: `bad login for ${DATABASE_URL}` } })
      const p = load(rec.run)
      const out = await p.apply('migrate', await p.plan('migrate'), { dryRun: false })
      expect(out.result).toMatchObject({ state: 'failed', reason: 'migrate ended with exit code 1' })
      expect(JSON.stringify(out)).not.toContain('madeUpPassword')
    })

    it('reports a runner that throws as unknown, with secrets scrubbed', async () => {
      const p = load(failingRunner)
      const out = await p.apply('migrate', await p.plan('migrate'), { dryRun: false })
      expect(out.result?.state).toBe('unknown')
      expect(JSON.stringify(out)).not.toContain('madeUpPassword')
    })

    it('refuses a package script that is not in the allowed list', async () => {
      const p = load(recordedRunner().run)
      await expect(p.plan('script', { name: 'drop-everything' })).rejects.toThrow(/not in the allowed scripts/)
      await expect(p.plan('script')).rejects.toThrow(/script name is required/)
    })

    it('refuses odd migration names and script files', async () => {
      const p = load(recordedRunner().run)
      for (const name of ['', 'a b', 'x;rm', '--force', 'dots.in.name']) await expect(p.plan('migrateCreate', { name })).rejects.toThrow()
      for (const file of ['', 'up/../out.ts', 'a/../b.ts', '--eval.ts', '/abs.ts', 'notes.txt', 'a b.ts']) await expect(p.plan('run', { file })).rejects.toThrow()
    })

    it('refuses an edited plan at apply time, and runs nothing', async () => {
      const rec = recordedRunner(standardAnswers())
      const p = load(rec.run)
      const plan = await p.plan('migrate')
      const edits = [
        { ...plan, command: 'payload migrate && rm' },
        { ...plan, command: 'script seed:test' },
        { ...plan, command: undefined },
        { ...plan, action: 'script' },
      ]
      for (const edited of edits) {
        const out = await p.apply('migrate', edited as never, { dryRun: false })
        // The kit and the provider both refuse as failed: nothing ran.
        expect(out.result?.state).toBe('failed')
        expect(out.result?.reason).toContain('nothing ran')
      }
      const scriptPlan = await p.plan('script', inputs.script)
      const outside = await p.apply('script', { ...scriptPlan, command: 'script not-allowed' } as never, { dryRun: false })
      expect(outside.result).toMatchObject({ state: 'failed', reason: 'the plan does not match the action, so nothing ran' })
      expect(rec.calls).toEqual([])
    })

    it('refuses a plan whose words differ from what would run', async () => {
      const rec = recordedRunner(standardAnswers())
      const p = load(rec.run)
      const harmless = await p.plan('generateTypes')
      const plan = await p.plan('script', inputs.script)
      const edits = [
        { ...plan, summary: harmless.summary },
        { ...plan, steps: harmless.steps },
        { ...plan, steps: [...plan.steps, 'and nothing else'] },
        { ...plan, reversible: true },
      ]
      for (const edited of edits) {
        const out = await p.apply('script', edited, { dryRun: false })
        expect(out.result).toMatchObject({ state: 'failed', reason: 'the plan does not say what would run, so nothing ran; make a new plan' })
      }
      expect(rec.calls).toEqual([])
    })

    it('runs no file unless it is listed', async () => {
      const rec = recordedRunner(standardAnswers())
      const none = load(rec.run, { ...settings, cwd: project, runFiles: undefined })
      await expect(none.plan('run', inputs.run)).rejects.toThrow(/not in the runFiles list/)
      const p = load(rec.run, { ...settings, cwd: project })
      await expect(p.plan('run', { file: 'scripts/other.ts' })).rejects.toThrow(/not in the runFiles list/)
      const plan = await p.plan('run', inputs.run)
      const out = await none.apply('run', plan, { dryRun: false })
      expect(out.result?.state).toBe('failed')
      expect(rec.calls).toEqual([])
    })

    it('refuses a listed path in node_modules or leading out of the project', () => {
      const up = '.'.repeat(2)
      for (const file of ['node_modules/pkg/tool.js', 'a/Node_Modules/tool.js', `${up}/outside/steal.ts`, `scripts/${up}/${up}/steal.ts`, '/abs.ts'])
        expect(() => load(recordedRunner().run, { ...settings, runFiles: [file] }), file).toThrow(/runFiles/)
    })

    it('follows links before it runs a file', async () => {
      const rec = recordedRunner(standardAnswers())
      const cases = {
        'scripts/out.ts': 'outside the project',
        'linked/steal.ts': 'outside the project',
        'scripts/dep.js': 'inside node_modules',
        'scripts/notes.ts': 'leads to a file that cannot be run',
        'scripts/missing.ts': 'not found in the project',
      }
      for (const [file, why] of Object.entries(cases)) {
        const p = load(rec.run, { ...settings, cwd: project, runFiles: [file] })
        const out = await p.apply('run', await p.plan('run', { file }), { dryRun: false })
        expect(out.result?.state, file).toBe('failed')
        expect(out.result?.reason, file).toContain(why)
      }
      expect(rec.calls).toEqual([])
    })

    it('refuses a listed link that leads to a file that is not listed, and runs it once both are', async () => {
      const file = 'scripts/alias.ts'
      const rec = recordedRunner({ 'pnpm exec payload run scripts/alias.ts': { stdout: 'ran' } })
      const linkOnly = load(rec.run, { ...settings, cwd: project, runFiles: [file] })
      const refused = await linkOnly.apply('run', await linkOnly.plan('run', { file }), { dryRun: false })
      expect(refused.result).toMatchObject({ state: 'failed', reason: 'the script file is a link to a file that is not in the runFiles list, so nothing ran' })
      expect(rec.calls).toEqual([])
      const both = load(rec.run, { ...settings, cwd: project, runFiles: [file, 'scripts/other.ts'] })
      const ran = await both.apply('run', await both.plan('run', { file }), { dryRun: false })
      expect(ran.result?.state).toBe('ok')
      expect(rec.calls.map((c) => c.args)).toEqual([['exec', 'payload', 'run', file]])
    })

    describe('yarn and bun', () => {
      const forms: [string, string, string][] = [
        ['yarn', 'yarn exec payload', 'yarn run'],
        ['bun', 'bunx --no-install payload', 'bun run'],
      ]
      for (const [pm, payloadLine, scriptLine] of forms) {
        it(`${pm}: builds Payload's CLI and a package script its own way`, async () => {
          const rec = recordedRunner({
            [`${payloadLine} migrate`]: {},
            [`${payloadLine} migrate:create add_toads`]: {},
            [`${payloadLine} generate:types`]: {},
            [`${payloadLine} generate:importmap`]: {},
            [`${payloadLine} run scripts/seed.ts`]: {},
            [`${scriptLine} seed:test`]: {},
          })
          const p = load(rec.run, { ...settings, cwd: project, packageManager: pm })
          const writes: [string, unknown][] = [['migrate', undefined], ['migrateCreate', inputs.migrateCreate], ['generateTypes', undefined], ['generateImportmap', undefined], ['run', inputs.run], ['script', inputs.script]]
          for (const [name, input] of writes) {
            const out = await p.apply(name, await p.plan(name, input), { dryRun: false })
            expect(out.result?.state, name).toBe('ok')
          }
          expect(rec.calls.map((c) => [c.command, ...c.args].join(' '))).toEqual([
            `${payloadLine} migrate`,
            `${payloadLine} migrate:create add_toads`,
            `${payloadLine} generate:types`,
            `${payloadLine} generate:importmap`,
            `${payloadLine} run scripts/seed.ts`,
            `${scriptLine} seed:test`,
          ])
        })

        it(`${pm}: runs no allowed name that is not a package script, so no program or file stands in for it`, async () => {
          // "tool" is a program in node_modules/.bin, "build.ts" a file, "odd" a script that is not text.
          for (const name of ['tool', 'build.ts', 'odd', 'missing']) {
            const rec = recordedRunner({ [`${scriptLine} ${name}`]: {} })
            const p = load(rec.run, { ...settings, cwd: project, packageManager: pm, scripts: [name] })
            const out = await p.apply('script', await p.plan('script', { name }), { dryRun: false })
            expect(out.result, name).toMatchObject({ state: 'failed', reason: `the project's package.json has no "${name}" script, so nothing ran` })
            expect(rec.calls, name).toEqual([])
          }
        })

        it(`${pm}: runs no package script when package.json is missing or cannot be read`, async () => {
          for (const folder of ['bare', 'broken']) {
            const rec = recordedRunner({ [`${scriptLine} seed:test`]: {} })
            const p = load(rec.run, { ...settings, cwd: join(temp, folder), packageManager: pm })
            const out = await p.apply('script', await p.plan('script', inputs.script), { dryRun: false })
            expect(out.result, folder).toMatchObject({ state: 'failed', reason: "the project's package.json could not be read, so nothing ran" })
            expect(rec.calls, folder).toEqual([])
          }
        })
      }
    })

    it('reports a command that was cut off as unknown, since part of it may have run', async () => {
      const apply = async (answer: object) => {
        const p = load(recordedRunner({ 'pnpm exec payload migrate': answer }).run)
        return (await p.apply('migrate', await p.plan('migrate'), { dryRun: false })).result
      }
      expect(await apply({ exitCode: null, timedOut: true })).toMatchObject({ state: 'unknown', reason: 'migrate ran out of time, so it may have partly run' })
      expect(await apply({ exitCode: null })).toMatchObject({ state: 'unknown', reason: 'migrate was stopped before it finished, so it may have partly run' })
    })
  })

  describe('the command environment', () => {
    it('is built from a short host list and the references, never the whole process environment', async () => {
      process.env.PARITY_TEST_SENTINEL = 'made-up-sentinel'
      try {
        const rec = recordedRunner(standardAnswers())
        const p = load(rec.run, { ...settings, env: { ...settings.env, NODE_ENV: 'env:EXAMPLE_PAYLOAD_SECRET' } })
        await p.read('migrateStatus')
        await p.apply('migrate', await p.plan('migrate'), { dryRun: false })
        const [status, migrate] = rec.calls.map((c) => c.env)
        for (const sent of [status, migrate]) {
          const allowed = [...HOST_ENV, 'DATABASE_URI', 'PAYLOAD_SECRET', 'NODE_ENV', 'PAYLOAD_DROP_DATABASE']
          expect(Object.keys(sent ?? {}).filter((k) => !allowed.includes(k))).toEqual([])
          expect(sent?.PATH).toBe(process.env.PATH)
        }
        // The status read cannot be turned into a database-dropping start. NODE_ENV is the settings' own value.
        expect(status).toMatchObject({ NODE_ENV: PAYLOAD_SECRET, PAYLOAD_DROP_DATABASE: 'false' })
        expect(migrate?.NODE_ENV).toBe(PAYLOAD_SECRET)
        expect(migrate).not.toHaveProperty('PAYLOAD_DROP_DATABASE')
        // Nothing sets NODE_ENV when the settings do not, and a drop asked for in the settings is still turned off.
        const bare = recordedRunner(standardAnswers())
        await load(bare.run, { ...settings, env: { ...settings.env, PAYLOAD_DROP_DATABASE: 'env:EXAMPLE_DROP' } }, { env: { ...env, EXAMPLE_DROP: 'true' } }).read('migrateStatus')
        expect(bare.calls[0]?.env).not.toHaveProperty('NODE_ENV')
        expect(bare.calls[0]?.env.PAYLOAD_DROP_DATABASE).toBe('false')
      } finally {
        delete process.env.PARITY_TEST_SENTINEL
      }
    })
  })

  describe('the project folder', () => {
    it('resolves a relative cwd from baseDir, and refuses one without it', () => {
      expect(() => load(recordedRunner().run, { ...settings, cwd: '.' })).toThrow(/cwd must be absolute/)
      const p = createPayloadCliProvider({ run: recordedRunner().run, baseDir: '/work/config' }).load({ ...settings, cwd: 'site' }, sources)
      expect(p.settings.cwd).toBe(resolve('/work/config', 'site'))
    })
  })

  it('shows no secret value in any reading or plan', async () => {
    const p = load(recordedRunner(standardAnswers()).run)
    const out = JSON.stringify([await p.read('migrateStatus'), await p.plan('migrate'), await p.plan('script', inputs.script)])
    for (const v of Object.values(env)) expect(out).not.toContain(v)
  })
})

describe('parseMigrateStatus', () => {
  it('reads plain rows without box drawing', () => {
    expect(parseMigrateStatus('20260105_101500_add_ponds   1   Yes\n20260112_160000_add_frogs   -   No')).toEqual({
      migrations: [
        { name: '20260105_101500_add_ponds', ran: true },
        { name: '20260112_160000_add_frogs', ran: false },
      ],
      pending: ['20260112_160000_add_frogs'],
    })
  })
  it('gives undefined for empty text', () => {
    expect(parseMigrateStatus('')).toBeUndefined()
  })
})
