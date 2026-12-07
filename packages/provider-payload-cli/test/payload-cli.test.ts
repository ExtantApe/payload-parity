import { describe, expect, it } from 'vitest'
import { runProviderContract } from '@extantape/parity-provider-kit/contract'
import { createPayloadCliProvider, parseMigrateStatus, type CommandRunner } from '../src/index.js'
import { DATABASE_URL, PAYLOAD_SECRET, failingRunner, recordedRunner, standardAnswers, text, type Recorded } from './recorded.js'

const settings = {
  cwd: '/work/example-site',
  packageManager: 'pnpm',
  scripts: ['seed:test'],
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

const load = (run: CommandRunner, raw: unknown = settings) => createPayloadCliProvider({ run }).load(raw, sources)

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
      const lines = { pnpm: 'pnpm exec payload', npm: 'npx --no-install payload', yarn: 'yarn payload', bun: 'bunx payload' }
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
        const p = load(rec.run)
        const plan = await p.plan(name, input)
        expect(plan.steps[0]).toBe(`Run \`${line}\` in /work/example-site`)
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
        // The kit refuses a malformed or mismatched plan as failed; the provider refuses an edited command as unknown.
        expect(['failed', 'unknown']).toContain(out.result?.state)
      }
      const scriptPlan = await p.plan('script', inputs.script)
      const outside = await p.apply('script', { ...scriptPlan, command: 'script not-allowed' } as never, { dryRun: false })
      expect(outside.result?.state).toBe('unknown')
      expect(rec.calls).toEqual([])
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
