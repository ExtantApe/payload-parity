import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type FetchInit, type FetchLike, type LookupLike } from '../src/index.js'

export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url)), 'utf8'))

type Route = { status?: number; body?: unknown; unreadable?: boolean }

export interface Recorded {
  fetch: FetchLike
  calls: { url: string; init: FetchInit }[]
  /** Calls that change something at the service. */
  writes(): number
}

// Answers from made-up fixtures, keyed by method and address. An address not listed gets a 404.
export function recordedFetch(routes: Record<string, Route>): Recorded {
  const calls: Recorded['calls'] = []
  return {
    calls,
    writes: () => calls.filter((c) => c.init.method !== 'GET').length,
    fetch: async (url, init) => {
      calls.push({ url, init })
      const route = routes[`${init.method} ${url}`]
      const status = route?.status ?? (route ? 200 : 404)
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
          if (route?.unreadable) throw new SyntaxError('Unexpected token < in JSON')
          return route?.body ?? {}
        },
      }
    },
  }
}

// Every made-up host name resolves to one public documentation address, so no test asks a real name server.
export const publicLookup: LookupLike = async () => [{ address: '203.0.113.10' }]

export const failingFetch: FetchLike = async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:443')
}
