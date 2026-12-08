import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { CommandRequest, CommandResult, CommandRunner } from '../src/index.js'

export const text = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/${name}.txt`, import.meta.url)), 'utf8')

export const DATABASE_URL = 'mongodb://example-user:madeUpPassword12345@db.example.invalid:27017/example'
export const PAYLOAD_SECRET = 'made-up-payload-secret-0001'

export interface Recorded {
  run: CommandRunner
  calls: CommandRequest[]
  /** Calls other than the read-only status check. */
  writes(): number
}

// Answers from made-up output, keyed by the command line. A command not listed ends with exit code 1.
export function recordedRunner(answers: Record<string, Partial<CommandResult>> = {}): Recorded {
  const calls: CommandRequest[] = []
  return {
    calls,
    writes: () => calls.filter((c) => !c.args.includes('migrate:status')).length,
    run: async (request) => {
      calls.push(request)
      const line = [request.command, ...request.args].join(' ')
      const answer = answers[line]
      return { exitCode: answer ? 0 : 1, stdout: '', stderr: '', ...answer }
    },
  }
}

export const standardAnswers = (status = 'migrate-status-pending'): Record<string, Partial<CommandResult>> => ({
  'pnpm exec payload migrate:status': { stdout: text(status) },
  'pnpm exec payload migrate': { stdout: 'Migrated 1 migration' },
  'pnpm exec payload migrate:create add_toads': { stdout: 'created' },
  'pnpm exec payload generate:types': { stdout: 'done' },
  'pnpm exec payload generate:importmap': { stdout: 'done' },
  'pnpm exec payload run scripts/seed.ts': { stdout: 'seeded' },
  'pnpm run seed:test': { stdout: 'seeded' },
})

export const failingRunner: CommandRunner = async () => {
  throw new Error(`spawn pnpm ENOENT while using ${DATABASE_URL}`)
}
