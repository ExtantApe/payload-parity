import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { beforeAll, expect, it } from 'vitest'

const app = fileURLToPath(new URL('../', import.meta.url))
const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url))

beforeAll(() => {
  const build = spawnSync('pnpm', ['--filter', '@extantape/parity-server...', 'build'], { cwd: app, encoding: 'utf8', shell: process.platform === 'win32' })
  expect(build.status, build.error?.message ?? build.stdout + build.stderr).toBe(0)
}, 60_000)

it('prints help without loading a config', () => {
  const result = spawnSync(process.execPath, [bin, '--help'], { cwd: app, encoding: 'utf8' })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('Usage: parity-server')
})

it('exits nonzero and reports the config error', () => {
  const result = spawnSync(process.execPath, [bin, '--config', 'test/bad.config.ts'], { cwd: app, encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('sites must be a list with at least one site')
  expect(result.stderr).not.toContain('at file:')
})
