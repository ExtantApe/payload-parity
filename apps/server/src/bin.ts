#!/usr/bin/env node
import { once } from 'node:events'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildSnapshot, loadConfig, loadTenants, readSite, withRedactedSecrets, type Snapshot } from '@extantape/parity-core'
import { createServer } from './index.js'

const HELP = 'Usage: parity-server [--config path] [--host address] [--port number]\n' +
  '                     [--allowed-host authority ...] [--trusted-network CIDR ...]\n' +
  '                     [--public-origin https://hostname]\n'

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      config: { type: 'string', default: 'parity.config.ts' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3000' },
      'allowed-host': { type: 'string', multiple: true },
      'trusted-network': { type: 'string', multiple: true, default: [] },
      'public-origin': { type: 'string' },
    },
  })
  if (values.help) {
    process.stdout.write(HELP)
    return
  }
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65535) {
    throw new Error('--port must be an integer from 0 to 65535')
  }

  const configPath = resolve(values.config)
  const config = await loadConfig(configPath)
  const baseDir = dirname(configPath)
  let latest: Snapshot | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopping = false

  const server = createServer({
    config, host: values.host, port,
    ...(values['allowed-host'] && { allowedHosts: values['allowed-host'] }),
    trustedNetworks: values['trusted-network'],
    ...(values['public-origin'] && { publicOrigin: values['public-origin'] }),
    snapshotSource: () => {
      if (!latest) throw new Error('Snapshot unavailable')
      return latest
    },
  })

  async function refresh(): Promise<void> {
    const now = new Date()
    latest = await withRedactedSecrets(async () => {
      const sites = await Promise.all(config.sites.map(async (site) => {
        const tenants = await loadTenants(site, { baseDir })
        return [site.name, await readSite(site, tenants, now)] as const
      }))
      return buildSnapshot(config, Object.fromEntries(sites), now)
    })
  }

  function schedule(): void {
    if (stopping) return
    // Avoid the one-millisecond overflow fallback in Node's timers.
    timer = setTimeout(() => {
      void refresh().catch(() => {
        process.stderr.write('Could not refresh the snapshot\n')
      }).finally(schedule)
    }, Math.min(config.staleAfterMs, 2_147_483_647))
    timer.unref()
  }

  function stop(): void {
    stopping = true
    clearTimeout(timer)
    if (server.listening) server.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  await refresh()
  if (stopping) return
  const listening = once(server, 'listening')
  server.listen()
  await listening
  if (stopping) {
    server.close()
    return
  }
  schedule()
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Server startup failed'
  process.stderr.write(message + '\n')
  process.exitCode = 1
})
