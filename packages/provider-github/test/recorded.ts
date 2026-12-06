import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FetchLike } from '../src/index.js'

export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url)), 'utf8'))

export const API = 'https://api.github.com/repos/example-org/example-site'

export const compareUrl = (base: string, head: string): string => `${API}/compare/${base}${'.'.repeat(3)}${head}`

export interface Recorded {
  fetch: FetchLike
  calls: { url: string; headers: Record<string, string> }[]
}

// Answers from made-up fixtures, keyed by the address asked for. An address not listed gets a 404.
export function recordedFetch(routes: Record<string, { status?: number; body?: unknown; unreadable?: boolean }>): Recorded {
  const calls: Recorded['calls'] = []
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers })
      const route = routes[url]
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

export const standardRoutes = (ci = 'runs-success'): Parameters<typeof recordedFetch>[0] => ({
  [`${API}/branches?per_page=100`]: { body: fixture('branches') },
  [`${API}/commits/main`]: { body: fixture('commit') },
  [`${API}/commits/dev`]: { body: fixture('commit') },
  [`${API}/pulls?state=open&per_page=50`]: { body: fixture('pulls') },
  [compareUrl('dev', 'feature/pond')]: { body: { ahead_by: 3, behind_by: 0, status: 'ahead' } },
  [compareUrl('main', 'dev')]: { body: { ahead_by: 0, behind_by: 2, status: 'behind' } },
  [`${API}/actions/runs?branch=main&per_page=1`]: { body: fixture(ci) },
  [`${API}/actions/runs?branch=dev&per_page=1`]: { body: fixture('runs-failure') },
})

export const failingFetch: FetchLike = async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:443')
}
